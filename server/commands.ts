// Chat commands ("/tp", "/msg", ...), modelled on Minecraft's.
import type { ChatLine } from '../shared/protocol';
import { DEV_LOGIN } from './auth';

// Operators may use /tp. OPS = usernames separated by commas, e.g. OPS=abhilash,bob (any upper/lower case).
// With `npm run dev` and no OPS set, everyone is an operator, for testing.
const OPS = new Set(
  (process.env.OPS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
export const isOp = (username: string) => (DEV_LOGIN && OPS.size === 0) || OPS.has(username.toLowerCase());

// A player who is online, as commands see them.
export type Online = { id: string; name: string; x: number; y: number; z: number };

export interface CommandContext {
  sender: Online;
  op: boolean;
  maxPlayers: number;
  players(): Online[];
  reply(kind: ChatLine['kind'], text: string): void;
  send(toId: string, line: ChatLine): void;
  // Moves a player; returns where they ended up (never inside the ground).
  teleport(id: string, x: number, y: number, z: number): { x: number; y: number; z: number };
  groundUnder(x: number, y: number): number;
}

type Command = { usage: string; help: string; opOnly?: boolean; run(ctx: CommandContext, args: string[]): void };

const COMMANDS: Record<string, Command> = {
  tp: {
    usage: '/tp <x> <y> <z> | /tp <player> | /tp <targets> <player> | /tp <targets> <x> <y> <z>',
    help: 'Teleport players. ~ means "from where I am", e.g. /tp ~ ~10 ~',
    opOnly: true,
    run: teleport,
  },
  msg: {
    usage: '/msg <player> <message>',
    help: 'Send a private message (also /tell, /w)',
    run(ctx, args) {
      if (args.length < 2) return ctx.reply('error', `Usage: ${this.usage}`);
      const to = select(ctx, args[0]);
      if (typeof to === 'string') return ctx.reply('error', to);
      if (to.length === 0) return ctx.reply('error', 'No player was found');
      const text = args.slice(1).join(' ');
      for (const p of to) {
        ctx.send(p.id, { kind: 'whisper', text: `${ctx.sender.name} whispers to you: ${text}` });
        ctx.reply('whisper', `You whisper to ${p.name}: ${text}`);
      }
    },
  },
  list: {
    usage: '/list',
    help: "Who's online",
    run(ctx) {
      const names = ctx.players().map((p) => p.name).sort((a, b) => a.localeCompare(b));
      ctx.reply('info', `There are ${names.length} of a max of ${ctx.maxPlayers} players online: ${names.join(', ')}`);
    },
  },
  help: {
    usage: '/help',
    help: 'This list',
    run(ctx) {
      for (const cmd of Object.values(COMMANDS)) {
        if (cmd.opOnly && !ctx.op) continue;
        ctx.reply('info', `${cmd.usage} — ${cmd.help}`);
      }
    },
  },
};
const ALIASES: Record<string, string> = { teleport: 'tp', tell: 'msg', w: 'msg' };

// Runs one command line (without its leading "/").
export function runCommand(ctx: CommandContext, line: string) {
  const [rawName = '', ...args] = line.trim().split(/\s+/);
  const name = rawName.toLowerCase();
  const cmd = COMMANDS[ALIASES[name] ?? name];
  if (!cmd) return ctx.reply('error', `Unknown command: /${rawName}. Type /help for a list of commands.`);
  if (cmd.opOnly && !ctx.op) return ctx.reply('error', `You don't have permission to use /${rawName}.`);
  cmd.run(ctx, args);
}

// ---------- /tp ----------

const LIMIT = 30_000_000; // the furthest anyone can be sent, as in Minecraft

function teleport(ctx: CommandContext, args: string[]) {
  const usage = `Usage: ${COMMANDS.tp.usage}`;
  const coords = (a: string[]) => (a.length === 2 || a.length === 3) && a.every(isCoord);

  let targets: Online[] = [ctx.sender];
  let dest = args;
  if (args.length === 0) return ctx.reply('error', usage);
  if (!coords(args) && args.length > 1) {
    const found = select(ctx, args[0]);
    if (typeof found === 'string') return ctx.reply('error', found);
    targets = found;
    dest = args.slice(1);
  }
  if (dest.length !== 1 && !coords(dest)) return ctx.reply('error', usage);
  if (targets.length === 0) return ctx.reply('error', 'No player was found');
  const who = targets.length === 1 ? targets[0].name : `${targets.length} players`;

  // To another player.
  if (dest.length === 1) {
    const to = select(ctx, dest[0]);
    if (typeof to === 'string') return ctx.reply('error', to);
    if (to.length === 0) return ctx.reply('error', 'No player was found');
    if (to.length > 1) return ctx.reply('error', 'Only one player is allowed, but the provided selector allows more than one');
    for (const t of targets) ctx.teleport(t.id, to[0].x, to[0].y, to[0].z);
    return ctx.reply('success', `Teleported ${who} to ${to[0].name}`);
  }

  // To coordinates; ~ is relative to whoever typed the command (as in Minecraft).
  if (dest.some((s) => s.startsWith('^'))) return ctx.reply('error', 'Local coordinates (^) are not supported; use numbers or ~');
  const s = ctx.sender;
  const x = coord(dest[0], s.x, true)!;
  const y = coord(dest[1], s.y, true)!;
  const z = dest[2] === undefined ? ctx.groundUnder(x, y) : coord(dest[2], s.z, false)!;
  if ([x, y, z].some((n) => !Number.isFinite(n) || Math.abs(n) > LIMIT)) return ctx.reply('error', 'Invalid position for teleport');
  let end = { x, y, z };
  for (const t of targets) end = ctx.teleport(t.id, x, y, z);
  ctx.reply('success', `Teleported ${who} to ${fmt(end.x)}, ${fmt(end.y)}, ${fmt(end.z)}`);
}

// A coordinate: a number, "~" (where you are) or "~5" (5 from where you are). Whole numbers given for
// x and y mean the middle of that tile, as Minecraft does. Returns null if it isn't one.
function coord(s: string, here: number, middle: boolean): number | null {
  const relative = s.startsWith('~');
  const rest = relative ? s.slice(1) : s;
  if (relative && rest === '') return here;
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(rest)) return null;
  const n = Number(rest);
  if (relative) return here + n;
  return middle && !rest.includes('.') ? n + 0.5 : n;
}
const isCoord = (s: string) => s.startsWith('^') || coord(s, 0, false) !== null;
const fmt = (n: number) => String(Number(n.toFixed(2)));

// Players matching a name or selector: @s (yourself), @p (nearest), @a/@e (everyone), @r (one at random).
// Returns an error message for a selector it doesn't understand.
function select(ctx: CommandContext, s: string): Online[] | string {
  const all = ctx.players();
  if (s.startsWith('@')) {
    if (s.includes('[')) return 'Selector options like [...] are not supported; use @s, @p, @a, @r or @e';
    const me = ctx.sender;
    switch (s) {
      case '@s':
        return [me];
      case '@a':
      case '@e':
        return all;
      case '@r':
        return all.length ? [all[Math.floor(Math.random() * all.length)]] : [];
      case '@p': {
        const dist = (p: Online) => (p.x - me.x) ** 2 + (p.y - me.y) ** 2 + (p.z - me.z) ** 2;
        return all.length ? [all.reduce((a, b) => (dist(b) < dist(a) ? b : a))] : [];
      }
      default:
        return `Unknown selector ${s}; use @s, @p, @a, @r or @e`;
    }
  }
  return all.filter((p) => p.name.toLowerCase() === s.toLowerCase());
}
