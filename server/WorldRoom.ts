import { Room, type Client } from 'colyseus';
import {
  PlayerState,
  PropState,
  ColumnState,
  WorldState,
  PROP_HP,
  ACTION_COOLDOWN_MS,
  PATCH_MS,
  SILENT_KICK_MS,
  TAKEN_OVER,
  CHAT_MAX,
  type ChatLine,
  type ChatSend,
  type InputMessage,
  type InteractMessage,
  type JoinOptions,
  type PingMessage,
} from '../shared/protocol';
import { World, TICK_MS, DEFAULT_STATS, type Body } from '../shared/world';
import { encodeColumn, decodeColumn, type BlockType } from '../shared/terrain';
import { PROP_DROPS, MAX_STACK, isItem, type ItemType } from '../shared/items';
import { getStorage, type Storage, type SavedWorld, type SavedPlayer } from './storage';
import { accountOf } from './auth';
import { runCommand, isOp, type Online } from './commands';

// Inputs arrive in bursts over a laggy connection. After a 0.5s hiccup the server must be able to
// catch up on all 30 queued steps, or they pile up for good and every later step arrives late.
const MAX_QUEUED = 60; // inputs waiting per player; extra ones are dropped
const MAX_BUDGET = 30; // most ticks a player can catch up on at once after lag
const SETTLE_AFTER_MS = 250; // if an airborne player sends nothing for this long, the server makes them fall anyway
const REACH_SLACK = 0.5; // extra reach the server allows, since it sees players slightly behind
const KEEP_CHUNKS_RADIUS = 48; // tiles around each player whose terrain the server keeps in memory
const SAVE_EVERY_MS = 10_000; // how often changes are saved
const CHAT_BURST = 5; // messages a player may send in a row...
const CHAT_PER_MS = 600; // ...after which they get one more per this many ms

type Inbox = {
  queue: InputMessage[];
  budget: number;
  quietMs: number;
  lastAction: number; // Date.now() of the last hit on a tree/rock
  lastHeard: number; // Date.now() of this player's last message
  account: string; // the login account playing this session
  chatAllowance: number; // messages they may send right now (refills over time)
  chatAt: number; // Date.now() when chatAllowance was last refilled
};

// Which saved world this server runs. Change it to start a fresh world without deleting the old one.
const WORLD_ID = process.env.WORLD_ID || 'main';
// The seed for a brand-new world. Once a world is saved, its seed comes from the save.
const NEW_WORLD_SEED = (Number(process.env.WORLD_SEED) || Math.floor(Math.random() * 2 ** 32)) >>> 0;

// One world: its own seed, terrain, players, and everything players changed.
export class WorldRoom extends Room<{ state: WorldState }> {
  autoDispose = false; // keep the world (and its changes) when everyone leaves
  maxClients = 50;
  maxMessagesPerSecond = 200;
  state = new WorldState();
  private world!: World;
  private inboxes = new Map<string, Inbox>();
  private sessionOfAccount = new Map<string, string>(); // account -> the session playing it
  private accounts = new Map<string, SavedPlayer>(); // saved records of everyone online, by account
  private storage?: Storage;
  private dirty = false; // changed since the last save
  private saving: Promise<void> | null = null;

  async onCreate() {
    this.patchRate = PATCH_MS;
    await this.loadWorld();

    this.onMessage('input', (client, msg: InputMessage) => {
      const inbox = this.heard(client);
      if (!inbox || typeof msg !== 'object' || !Number.isInteger(msg?.seq)) return;
      // Only accept -1, 0 or 1 so nobody can send a bigger direction to move faster.
      const x = Math.sign(Number(msg.x) || 0);
      const y = Math.sign(Number(msg.y) || 0);
      const j = msg.j ? 1 : 0;
      if (inbox.queue.length < MAX_QUEUED) inbox.queue.push({ seq: msg.seq, x, y, j });
    });

    this.onMessage('interact', (client, msg: InteractMessage) => this.interact(client, msg));
    this.onMessage('chat', (client, msg: ChatSend) => this.chat(client, msg));

    this.onMessage('ping', (client, msg: PingMessage) => {
      this.heard(client);
      if (typeof msg?.t === 'number') client.send('pong', msg.t);
    });

    this.setSimulationInterval((deltaMs) => this.tick(deltaMs), TICK_MS);

    // Every few seconds, free terrain no player is near.
    this.clock.setInterval(() => {
      const points = [...this.state.players.values()].map(bodyOf);
      this.world.forgetChunksAwayFrom([this.world.spawn, ...points], KEEP_CHUNKS_RADIUS);
    }, 5000);

    // Remove players whose game has stopped. Their connection can stay open (the browser answers
    // network pings by itself), so without this they'd stand frozen in the world forever.
    this.clock.setInterval(() => {
      const now = Date.now();
      for (const [id, inbox] of this.inboxes) {
        if (now - inbox.lastHeard > SILENT_KICK_MS) {
          console.log(`${id} went silent; removing`);
          this.clients.getById(id)?.leave();
        }
      }
    }, 1000);

    this.clock.setInterval(() => {
      this.save();
      for (const id of this.inboxes.keys()) this.savePlayer(id);
    }, SAVE_EVERY_MS);
  }

  // The server is shutting down (e.g. Render restarting it): save what's left.
  async onDispose() {
    await Promise.all([this.save(), ...[...this.inboxes.keys()].map((id) => this.savePlayer(id))]);
  }

  // Note that a player's game is still running; returns their inbox.
  private heard(client: Client) {
    const inbox = this.inboxes.get(client.sessionId);
    if (inbox) inbox.lastHeard = Date.now();
    return inbox;
  }

  // Runs before onJoin: only signed-in players with a character get in.
  async onAuth(_client: Client, options: JoinOptions) {
    const account = await accountOf(options?.token);
    if (!account) throw new Error('Please sign in again.');
    const saved = await (await getStorage()).loadPlayer(account);
    if (!saved) throw new Error('Create a character first.');
    return { account, saved };
  }

  onJoin(client: Client) {
    const { account, saved } = client.auth as { account: string; saved: SavedPlayer };
    let record = saved;
    // Already playing in another tab (or a connection that hasn't timed out yet): this one takes
    // over, carrying on from where that one was.
    const oldId = this.sessionOfAccount.get(account);
    if (oldId) {
      record = this.recordOf(oldId) ?? record;
      this.inboxes.delete(oldId); // so its leaving doesn't save over this session
      this.state.players.delete(oldId);
      this.clients.getById(oldId)?.leave(TAKEN_OVER);
    }
    this.accounts.set(account, record);
    this.sessionOfAccount.set(account, client.sessionId);

    // Back where they left off in this world, or at spawn. Never inside ground built since.
    const place = record.place?.world === WORLD_ID ? record.place : null;
    const start: Body = place
      ? { gx: place.x, gy: place.y, z: Math.max(place.z, this.world.groundUnder(place.x, place.y)), vz: 0 }
      : this.world.spawn;

    const player = new PlayerState();
    player.name = record.username;
    player.race = record.race;
    player.cls = record.cls;
    player.x = start.gx;
    player.y = start.gy;
    player.z = start.z;
    player.vz = start.vz;
    player.dirX = 0;
    player.dirY = 0;
    player.seq = 0;
    player.jumpHeight = DEFAULT_STATS.jumpHeight;
    player.actions = 0;
    player.warps = 0;
    for (const [item, n] of Object.entries(record.inventory ?? {})) if (isItem(item)) player.inventory.set(item, n);
    this.state.players.set(client.sessionId, player);
    this.inboxes.set(client.sessionId, {
      queue: [],
      budget: 0,
      quietMs: 0,
      lastAction: 0,
      lastHeard: Date.now(),
      account,
      chatAllowance: CHAT_BURST,
      chatAt: Date.now(),
    });
    console.log(`${record.username} joined (${this.state.players.size} online)`);
    // Not when a tab takes over from another: that player never left.
    if (!oldId) this.broadcast('chat', { kind: 'info', text: `${record.username} joined the game` } satisfies ChatLine, { except: client });
  }

  async onLeave(client: Client) {
    const inbox = this.inboxes.get(client.sessionId);
    if (!inbox) return; // taken over by another session, which already carried on from here
    const done = this.savePlayer(client.sessionId);
    const name = this.state.players.get(client.sessionId)?.name;
    console.log(`${name} left (${this.state.players.size - 1} online)`);
    this.broadcast('chat', { kind: 'info', text: `${name} left the game` } satisfies ChatLine, { except: client });
    this.sessionOfAccount.delete(inbox.account);
    this.accounts.delete(inbox.account);
    this.state.players.delete(client.sessionId);
    this.inboxes.delete(client.sessionId);
    await done;
  }

  // A session's account record, updated with where its player is and what they carry right now.
  private recordOf(sessionId: string): SavedPlayer | null {
    const inbox = this.inboxes.get(sessionId);
    const player = this.state.players.get(sessionId);
    const record = inbox && this.accounts.get(inbox.account);
    if (!player || !record) return null;
    record.inventory = Object.fromEntries(player.inventory.entries());
    record.place = { world: WORLD_ID, x: player.x, y: player.y, z: player.z };
    return record;
  }

  private async savePlayer(sessionId: string) {
    const record = this.recordOf(sessionId);
    if (!record || !this.storage) return;
    try {
      await this.storage.savePlayer(record);
    } catch (err) {
      console.error(`saving player ${record.username} failed:`, err);
    }
  }

  // Hit a tree or rock. The server checks everything: it exists, you're close enough, you're not too fast.
  // Whoever breaks it gets its drops.
  private interact(client: Client, msg: InteractMessage) {
    const player = this.state.players.get(client.sessionId);
    const inbox = this.heard(client);
    if (!player || !inbox || !Number.isInteger(msg?.x) || !Number.isInteger(msg?.y)) return;

    const kind = this.world.propAt(msg.x, msg.y);
    if (!kind) return;
    const now = Date.now();
    if (now - inbox.lastAction < ACTION_COOLDOWN_MS) return;
    if (!this.world.inReach(bodyOf(player), msg.x, msg.y, REACH_SLACK)) return;
    inbox.lastAction = now;
    player.actions = (player.actions + 1) % 65536;

    const key = `${msg.x},${msg.y}`;
    let prop = this.state.props.get(key);
    if (!prop) {
      prop = new PropState();
      prop.x = msg.x;
      prop.y = msg.y;
      prop.hp = PROP_HP[kind];
      this.state.props.set(key, prop);
    }
    prop.hp -= 1;
    if (prop.hp === 0) {
      this.world.removeProp(msg.x, msg.y);
      const drop = PROP_DROPS[kind];
      addItem(player, drop.item, drop.count);
    }
    this.dirty = true;
  }

  // ---------- Chat and commands ----------

  private chat(client: Client, msg: ChatSend) {
    const player = this.state.players.get(client.sessionId);
    const inbox = this.heard(client);
    if (!player || !inbox || typeof msg?.text !== 'string') return;
    // No control characters, no surrounding spaces, no novels.
    const text = msg.text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, CHAT_MAX);
    if (!text) return;

    const now = Date.now();
    inbox.chatAllowance = Math.min(CHAT_BURST, inbox.chatAllowance + (now - inbox.chatAt) / CHAT_PER_MS);
    inbox.chatAt = now;
    const reply = (kind: ChatLine['kind'], text: string) => client.send('chat', { kind, text } satisfies ChatLine);
    if (inbox.chatAllowance < 1) return reply('error', "You're sending messages too fast. Wait a moment.");
    inbox.chatAllowance -= 1;

    if (!text.startsWith('/')) {
      console.log(`<${player.name}> ${text}`);
      this.broadcast('chat', { kind: 'chat', from: player.name, text } satisfies ChatLine);
      return;
    }
    console.log(`${player.name} ran ${text}`);
    const online = (id: string, p: PlayerState): Online => ({ id, name: p.name, x: p.x, y: p.y, z: p.z });
    runCommand(
      {
        sender: online(client.sessionId, player),
        op: isOp(player.name),
        maxPlayers: this.maxClients,
        players: () => [...this.state.players.entries()].map(([id, p]) => online(id, p)),
        reply,
        send: (id, line) => this.clients.getById(id)?.send('chat', line),
        teleport: (id, x, y, z) => this.teleport(id, x, y, z),
        groundUnder: (x, y) => this.world.groundUnder(x, y),
      },
      text.slice(1),
    );
  }

  // Move a player somewhere at once. Their browser jumps there too (see `warps`).
  private teleport(id: string, x: number, y: number, z: number) {
    const player = this.state.players.get(id);
    const inbox = this.inboxes.get(id);
    if (!player || !inbox) return { x, y, z };
    // Steps they sent before the teleport would move them from the new spot; drop them, and mark them
    // done so their browser drops them too.
    const last = inbox.queue[inbox.queue.length - 1];
    if (last) player.seq = last.seq;
    inbox.queue.length = 0;
    player.x = x;
    player.y = y;
    player.z = Math.max(z, this.world.groundUnder(x, y)); // never inside the ground
    player.vz = 0;
    player.warps = (player.warps + 1) % 65536;
    return { x: player.x, y: player.y, z: player.z };
  }

  // Blocks can't be broken or placed for now, but worlds saved while they could still load their
  // changed columns. Changes a column in the world and tells everyone.
  private setColumn(x: number, y: number, blocks: BlockType[]) {
    this.world.setColumn(x, y, blocks);
    const column = new ColumnState();
    column.x = x;
    column.y = y;
    column.blocks = encodeColumn(blocks);
    this.state.columns.set(`${x},${y}`, column);
  }

  // ---------- Saving ----------

  private async loadWorld() {
    let saved: SavedWorld | null = null;
    try {
      this.storage = await getStorage();
      saved = await this.storage.load(WORLD_ID);
    } catch (err) {
      // Better to keep playing than to refuse everyone; but say loudly that nothing is saved.
      console.error('!!! Could not open or read the save. This world will NOT be saved:', err);
      this.storage = undefined;
    }

    this.state.seed = saved?.seed ?? NEW_WORLD_SEED;
    this.world = new World(this.state.seed);
    for (const [x, y, hp] of saved?.props ?? []) {
      const prop = new PropState();
      prop.x = x;
      prop.y = y;
      prop.hp = hp;
      this.state.props.set(`${x},${y}`, prop);
      if (hp === 0) this.world.removeProp(x, y);
    }
    for (const [x, y, blocks] of saved?.columns ?? []) this.setColumn(x, y, decodeColumn(blocks));
    this.dirty = !saved; // a new world: save its seed straight away

    const where = this.storage?.where ?? 'nowhere';
    if (saved) {
      const changes = (saved.props?.length ?? 0) + (saved.columns?.length ?? 0);
      console.log(`loaded world "${WORLD_ID}" (seed ${saved.seed}, ${changes} changes) from ${where}`);
    } else {
      console.log(`new world "${WORLD_ID}" with seed ${this.state.seed}; saving to ${where}`);
    }
  }

  // Save if anything changed. Returns when the save (if any) is done.
  private save(): Promise<void> {
    if (this.saving) return this.saving.then(() => this.save());
    if (!this.dirty || !this.storage) return Promise.resolve();
    this.dirty = false;
    const data: SavedWorld = {
      version: 1,
      seed: this.state.seed,
      props: [...this.state.props.values()].map((p) => [p.x, p.y, p.hp]),
      columns: [...this.world.editedColumns()].map(([key, blocks]) => {
        const [x, y] = key.split(',').map(Number);
        return [x, y, encodeColumn(blocks)];
      }),
    };
    this.saving = this.storage
      .save(WORLD_ID, data)
      .catch((err) => {
        console.error('saving the world failed; will retry:', err);
        this.dirty = true;
      })
      .finally(() => (this.saving = null));
    return this.saving;
  }

  // ---------- Movement ----------

  // Each player may move one step per TICK_MS of real time, however fast they send inputs.
  private tick(deltaMs: number) {
    for (const [id, inbox] of this.inboxes) {
      const player = this.state.players.get(id);
      if (!player) continue;
      inbox.budget = Math.min(inbox.budget + deltaMs / TICK_MS, MAX_BUDGET);

      if (inbox.queue.length === 0) {
        // Normal browsers keep sending while in the air; this stops anyone hovering by going quiet.
        inbox.quietMs += deltaMs;
        if (inbox.quietMs > SETTLE_AFTER_MS && !this.world.isOnGround(bodyOf(player))) {
          this.applyStep(player, { seq: player.seq, x: 0, y: 0, j: 0 });
        }
        continue;
      }

      inbox.quietMs = 0;
      while (inbox.budget >= 1 && inbox.queue.length > 0) {
        const input = inbox.queue.shift()!;
        this.applyStep(player, input);
        player.seq = input.seq;
        inbox.budget -= 1;
      }
    }
  }

  private applyStep(player: PlayerState, input: InputMessage) {
    const next = this.world.step(bodyOf(player), { x: input.x, y: input.y, jump: input.j === 1 }, {
      jumpHeight: player.jumpHeight,
    });
    player.x = next.gx;
    player.y = next.gy;
    player.z = next.z;
    player.vz = next.vz;
    player.dirX = input.x;
    player.dirY = input.y;
  }
}

const bodyOf = (p: PlayerState): Body => ({ gx: p.x, gy: p.y, z: p.z, vz: p.vz });

function addItem(player: PlayerState, item: ItemType, count: number) {
  player.inventory.set(item, Math.min(MAX_STACK, (player.inventory.get(item) ?? 0) + count));
}
