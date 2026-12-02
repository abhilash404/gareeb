// The chat box in the bottom-left corner, like Minecraft's: T or Enter opens it, "/" opens it with a
// slash ready for a command, Enter sends, Esc closes, Up/Down go through what you sent before.
// Messages fade after a few seconds; opening the chat shows them all again.
import { CHAT_MAX, type ChatLine } from '../shared/protocol';

const SHOW_MS = 10_000; // how long a new message stays visible while the chat is closed
const KEEP_LINES = 100;
const KEEP_HISTORY = 50;

export class Chat {
  private box: HTMLElement;
  private log: HTMLElement;
  private input: HTMLInputElement;
  private history: string[] = [];
  private historyAt = 0; // position while going through history with Up/Down
  private draft = '';

  // send: a message or command was entered. onOpen/onClose: the game should stop/resume reading keys.
  constructor(
    private send: (text: string) => void,
    private onOpen: () => void,
    private onClose: () => void,
  ) {
    this.box = document.getElementById('chat')!;
    this.log = this.box.querySelector('.log')!;
    this.input = this.box.querySelector('input')!;
    this.input.maxLength = CHAT_MAX;
    window.addEventListener('keydown', this.openKeys, true);
    this.input.addEventListener('keydown', this.inputKeys);
    this.input.addEventListener('blur', () => this.close());
  }

  get isOpen() {
    return this.box.classList.contains('open');
  }

  add(line: ChatLine) {
    const el = document.createElement('div');
    el.className = `line ${line.kind}`;
    if (line.from) {
      const name = document.createElement('span');
      name.className = 'from';
      name.textContent = `<${line.from}> `;
      el.append(name);
    }
    el.append(line.text);
    this.log.append(el);
    while (this.log.children.length > KEEP_LINES) this.log.firstElementChild!.remove();
    this.log.scrollTop = this.log.scrollHeight;
    setTimeout(() => el.classList.add('old'), SHOW_MS);
  }

  private open(prefill: string) {
    this.box.classList.add('open');
    this.input.value = prefill;
    this.historyAt = this.history.length;
    this.input.focus();
    this.log.scrollTop = this.log.scrollHeight;
    this.onOpen();
  }

  private close() {
    if (!this.isOpen) return;
    this.box.classList.remove('open');
    this.input.value = '';
    this.input.blur();
    this.onClose();
  }

  // While playing: T or Enter opens the chat, "/" opens it with a slash.
  private openKeys = (e: KeyboardEvent) => {
    if (this.isOpen || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return; // e.g. sign-in form
    if (document.getElementById('chat')!.hidden) return; // not in the world yet
    const key = e.key.toLowerCase();
    if (key !== 't' && key !== 'enter' && key !== '/') return;
    e.preventDefault(); // so the key itself isn't typed into the box
    e.stopPropagation();
    this.open(key === '/' ? '/' : '');
  };

  private inputKeys = (e: KeyboardEvent) => {
    e.stopPropagation(); // typing must not move the player or pick hotbar slots
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const text = this.input.value.trim();
      if (text) {
        this.send(text);
        if (this.history[this.history.length - 1] !== text) this.history.push(text);
        if (this.history.length > KEEP_HISTORY) this.history.shift();
      }
      this.close();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (this.historyAt === this.history.length) this.draft = this.input.value;
      this.historyAt = Math.max(0, Math.min(this.history.length, this.historyAt + (e.key === 'ArrowUp' ? -1 : 1)));
      this.input.value = this.history[this.historyAt] ?? this.draft;
    }
  };
}
