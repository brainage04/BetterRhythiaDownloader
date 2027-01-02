import { assert, choice, expect, host, test, type Choice } from '@anomaly/tear/mbt';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const SOURCE = readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');
const ORIGIN = 'https://www.rhythia.com';
const MAP_CARD_SELECTOR = [
  'a[href^="/maps/"]',
  'a[href^="https://www.rhythia.com/maps/"]',
  'a[href^="https://rhythia.com/maps/"]',
].join(',');
const BUTTON_SELECTOR = '[data-brd-download-button]';
const SETTLE_MS = 150;

type Route = '/maps?page=1' | '/maps?page=2' | '/maps?page=3' | '/home';
const ROUTES: readonly Route[] = ['/maps?page=1', '/maps?page=2', '/maps?page=3', '/home'];
const MAPS_BY_ROUTE: Record<Route, readonly { id: number; beatmapFile: string | null }[]> = {
  '/maps?page=1': [
    { id: 2, beatmapFile: 'https://files.example/page1-2.sspm' },
    { id: 4, beatmapFile: 'https://files.example/page1-4.sspm' },
  ],
  '/maps?page=2': [
    { id: 2, beatmapFile: 'https://files.example/page2-2.sspm' },
    { id: 3, beatmapFile: 'https://files.example/page2-3.sspm' },
  ],
  '/maps?page=3': [
    { id: 3, beatmapFile: null },
    { id: 5, beatmapFile: 'https://files.example/page3-5.sspm' },
  ],
  '/home': [],
};
const CARDS_BY_ROUTE: Record<Route, readonly number[]> = {
  '/maps?page=1': [2, 4],
  '/maps?page=2': [2, 3],
  '/maps?page=3': [3, 5],
  '/home': [],
};

type Action =
  | { op: 'goto'; to: Route }
  | { op: 'back' }
  | { op: 'respond'; requestId: number; kind: 'ok' | 'http' | 'dataError' | 'network' }
  | { op: 'click'; cardId: number }
  | { op: 'rerender' };

type ClickEvent = {
  prevented: boolean;
  stopped: boolean;
  immediateStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
};

type Reply =
  | { op: 'goto'; to: Route }
  | { op: 'back'; moved: boolean }
  | {
      op: 'respond';
      requestId: number;
      kind: 'ok' | 'http' | 'dataError' | 'network';
      delivered: boolean;
      requestRouteKey: string | null;
    }
  | {
      op: 'click';
      cardId: number;
      clicked: boolean;
      buttonUrl: string;
      openedNow: string[];
      prevented: boolean;
      stopped: boolean;
    }
  | { op: 'rerender' };

interface ButtonSnapshot {
  downloadUrl: string;
  unavailable: boolean;
  ariaLabel: string | undefined;
}

interface CardSnapshot {
  id: number;
  href: string;
  buttons: ButtonSnapshot[];
}

interface BrowserSnapshot {
  routeKey: string;
  isMapsListing: boolean;
  cards: CardSnapshot[];
  pending: { id: number; routeKey: string }[];
  openCalls: string[];
  historyDepth: number;
  timerErrors: string[];
}

interface Model {
  expectedByRoute: Record<string, Record<number, string | null>>;
}

class ButtonShim {
  parent: CardShim | null = null;

  remove(): void {
    if (!this.parent) return;
    this.parent.buttons.splice(this.parent.buttons.indexOf(this), 1);
    this.parent.document.scheduleMutation();
    this.parent = null;
  }

  type = 'button';
  className = '';
  innerHTML = '';
  readonly dataset: Record<string, string> = {};
  readonly attrs: Record<string, string> = {};
  readonly listeners: ((event: ClickEvent) => void)[] = [];

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  toggleAttribute(name: string, force?: boolean): void {
    const on = force === undefined ? !(name in this.attrs) : force;
    if (on) this.attrs[name] = '';
    else delete this.attrs[name];
  }

  addEventListener(type: string, listener: (event: ClickEvent) => void): void {
    if (type === 'click') this.listeners.push(listener);
  }

  click(event: ClickEvent): void {
    for (const listener of this.listeners) listener.call(this, event);
  }
}

class CardShim {
  readonly buttons: ButtonShim[] = [];

  constructor(
    readonly document: DocumentShim,
    readonly mapId: number,
    readonly href: string,
  ) {}

  getAttribute(name: string): string | null {
    return name === 'href' ? this.href : null;
  }

  querySelectorAll(selector: string): ButtonShim[] {
    if (selector !== BUTTON_SELECTOR) return [];
    return this.buttons.filter((button) => button.dataset.brdDownloadButton === 'true');
  }

  querySelector(selector: string): ButtonShim | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  append(button: ButtonShim): void {
    button.parent = this;
    this.buttons.push(button);
    this.document.scheduleMutation();
  }
}

class DocumentShim {
  cards: CardShim[] = [];
  readonly observers = new Set<{ callback: (mutations: unknown[], observer: unknown) => void }>();
  readonly documentElement = {};
  mutationScheduled = false;

  createElement(tag: string): ButtonShim {
    if (tag !== 'button') throw new Error(`unexpected createElement(${tag})`);
    return new ButtonShim();
  }

  querySelectorAll(selector: string): CardShim[] | ButtonShim[] {
    if (selector === BUTTON_SELECTOR) return this.cards.flatMap((card) => card.querySelectorAll(selector));
    return selector === MAP_CARD_SELECTOR ? [...this.cards] : [];
  }

  scheduleMutation(): void {
    if (this.mutationScheduled) return;
    this.mutationScheduled = true;
    queueMicrotask(() => {
      this.mutationScheduled = false;
      for (const observer of [...this.observers]) observer.callback([], observer);
    });
  }
}

interface Request {
  id: number;
  routeKey: string;
  state: 'pending' | 'resolved' | 'rejected' | 'aborted';
  resolve?: (response: FakeResponse) => void;
  reject?: (error: unknown) => void;
}

interface FakeResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json(): Promise<unknown>;
}

interface Timer {
  id: number;
  at: number;
  fn: () => unknown;
  cancelled: boolean;
}

function flushMicrotasks(): Promise<void> {
  return (async () => {
    for (let index = 0; index < 80; index += 1) await Promise.resolve();
  })();
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function asRouteKey(pathname: string, search: string): Route {
  const key = pathname + search;
  if ((ROUTES as readonly string[]).includes(key)) return key as Route;
  return '/home';
}

class BrowserProbe {
  readonly document = new DocumentShim();
  readonly location = { pathname: '/home', search: '', origin: ORIGIN };
  readonly historyStack: string[] = ['/home'];
  readonly popstateListeners: ((event: { type: string }) => void)[] = [];
  readonly requests = new Map<number, Request>();
  readonly timers = new Map<number, Timer>();
  readonly openCalls: { url: string; target: string; features: string }[] = [];
  readonly timerErrors: string[] = [];
  readonly history: { pushState: (...args: unknown[]) => unknown; replaceState: (...args: unknown[]) => unknown };
  clock = 0;
  nextRequestId = 0;
  nextTimerId = 0;

  constructor(source = SOURCE) {
    const probe = this;
    const setLocation = (url: string) => {
      const parsed = new URL(url, ORIGIN + probe.location.pathname + probe.location.search);
      probe.location.pathname = parsed.pathname;
      probe.location.search = parsed.search;
    };
    const originalPush = (_state: unknown, _title: unknown, rawUrl: unknown) => {
      setLocation(typeof rawUrl === 'string' ? rawUrl : '/home');
      probe.historyStack.push(probe.routeKey());
      return undefined;
    };
    const originalReplace = (_state: unknown, _title: unknown, rawUrl: unknown) => {
      setLocation(typeof rawUrl === 'string' ? rawUrl : '/home');
      probe.historyStack[probe.historyStack.length - 1] = probe.routeKey();
      return undefined;
    };
    this.history = { pushState: originalPush, replaceState: originalReplace };

    const timerApi = (fn: (...args: unknown[]) => unknown, ms = 0): number => {
      const id = ++probe.nextTimerId;
      probe.timers.set(id, { id, at: probe.clock + ms, fn, cancelled: false });
      return id;
    };
    const clearTimer = (id: number) => {
      const timer = probe.timers.get(id);
      if (timer) timer.cancelled = true;
      probe.timers.delete(id);
    };

    class MutationObserverShim {
      readonly callback: (mutations: unknown[], observer: unknown) => void;
      constructor(callback: (mutations: unknown[], observer: unknown) => void) {
        this.callback = callback;
      }
      observe(): void {
        probe.document.observers.add(this);
      }
      disconnect(): void {
        probe.document.observers.delete(this);
      }
    }

    const sandbox: Record<string, unknown> = {
      document: this.document,
      location: this.location,
      history: this.history,
      localStorage: { getItem: () => null },
      setTimeout: timerApi,
      clearTimeout: clearTimer,
      fetch: (input: unknown, init?: { body?: string; signal?: AbortSignal }) => this.fetch(init),
      addEventListener: (type: string, listener: (event: { type: string }) => void) => {
        if (type === 'popstate') this.popstateListeners.push(listener);
      },
      open: (url: string, target = '', features = '') => {
        this.openCalls.push({ url, target, features });
        return null;
      },
      MutationObserver: MutationObserverShim,
      AbortController,
      URL,
      URLSearchParams,
      DOMException,
      console: { log() {}, warn() {}, error() {} },
    };
    const context = createContext(sandbox);
    runInContext('window = globalThis;', context);
    runInContext(source, context);
  }

  routeKey(): Route {
    return asRouteKey(this.location.pathname, this.location.search);
  }

  isMapsListing(): boolean {
    return this.location.pathname === '/maps';
  }

  fetch(init?: { body?: string; signal?: AbortSignal }): Promise<FakeResponse> {
    const id = ++this.nextRequestId;
    const request: Request = { id, routeKey: this.routeKey(), state: 'pending' };
    const { promise, resolve, reject } = Promise.withResolvers<FakeResponse>();
    request.resolve = resolve;
    request.reject = reject;
    this.requests.set(id, request);
    const signal = init?.signal;
    if (signal) {
      if (signal.aborted) {
        this.abortRequest(request);
      } else {
        signal.addEventListener('abort', () => this.abortRequest(request), { once: true });
      }
    }
    return promise;
  }

  abortRequest(request: Request): void {
    if (request.state !== 'pending') return;
    request.state = 'aborted';
    request.reject?.(abortError());
  }

  renderCards(): void {
    const ids = CARDS_BY_ROUTE[this.routeKey()] ?? [];
    this.document.cards = ids.map((id) => new CardShim(this.document, id, `/maps/${id}`));
    this.document.scheduleMutation();
  }

  async advance(ms: number): Promise<void> {
    const target = this.clock + ms;
    for (;;) {
      let next: Timer | undefined;
      for (const timer of this.timers.values()) {
        if (timer.cancelled || timer.at > target) continue;
        if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.clock = next.at;
      try {
        const result = next.fn();
        if (result && typeof (result as Promise<unknown>).catch === 'function') {
          (result as Promise<unknown>).catch((error: unknown) => this.timerErrors.push(String(error)));
        }
      } catch (error) {
        this.timerErrors.push(String(error));
      }
      await flushMicrotasks();
    }
    this.clock = target;
    await flushMicrotasks();
  }

  mapsForRoute(routeKey: string): { id: number; beatmapFile: string | null }[] {
    return [...(MAPS_BY_ROUTE[routeKey as Route] ?? [])];
  }

  async act(action: Action): Promise<Reply> {
    switch (action.op) {
      case 'goto': {
        this.history.pushState(null, '', action.to);
        this.renderCards();
        await flushMicrotasks();
        await this.advance(SETTLE_MS);
        return { op: 'goto', to: action.to };
      }
      case 'back': {
        if (this.historyStack.length <= 1) return { op: 'back', moved: false };
        this.historyStack.pop();
        const previous = this.historyStack[this.historyStack.length - 1]!;
        const parsed = new URL(previous, ORIGIN + this.location.pathname + this.location.search);
        this.location.pathname = parsed.pathname;
        this.location.search = parsed.search;
        this.renderCards();
        for (const listener of [...this.popstateListeners]) listener({ type: 'popstate' });
        await flushMicrotasks();
        await this.advance(SETTLE_MS);
        return { op: 'back', moved: true };
      }
      case 'rerender': {
        this.renderCards();
        await flushMicrotasks();
        return { op: 'rerender' };
      }
      case 'respond': {
        const request = this.requests.get(action.requestId);
        if (!request || request.state !== 'pending') {
          await flushMicrotasks();
          return {
            op: 'respond',
            requestId: action.requestId,
            kind: action.kind,
            delivered: false,
            requestRouteKey: request ? request.routeKey : null,
          };
        }
        if (action.kind === 'ok') {
          const maps = this.mapsForRoute(request.routeKey);
          request.state = 'resolved';
          request.resolve?.({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => JSON.parse(JSON.stringify({ beatmaps: maps })) as unknown,
          });
        } else if (action.kind === 'http') {
          request.state = 'resolved';
          request.resolve?.({
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            json: async () => ({}),
          });
        } else if (action.kind === 'dataError') {
          request.state = 'resolved';
          request.resolve?.({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ error: 'listing unavailable' }),
          });
        } else {
          request.state = 'rejected';
          request.reject?.(new TypeError('Failed to fetch'));
        }
        await flushMicrotasks();
        return {
          op: 'respond',
          requestId: action.requestId,
          kind: action.kind,
          delivered: true,
          requestRouteKey: request.routeKey,
        };
      }
      case 'click': {
        const card = this.document.cards.find((entry) => entry.mapId === action.cardId);
        const button = card?.querySelector(BUTTON_SELECTOR) ?? null;
        if (!button) {
          return {
            op: 'click',
            cardId: action.cardId,
            clicked: false,
            buttonUrl: '',
            openedNow: [],
            prevented: false,
            stopped: false,
          };
        }
        const before = this.openCalls.length;
        const event: ClickEvent = {
          prevented: false,
          stopped: false,
          immediateStopped: false,
          preventDefault() {
            this.prevented = true;
          },
          stopPropagation() {
            this.stopped = true;
          },
          stopImmediatePropagation() {
            this.stopped = true;
            this.immediateStopped = true;
          },
        };
        button.click(event);
        return {
          op: 'click',
          cardId: action.cardId,
          clicked: true,
          buttonUrl: button.dataset.brdDownloadUrl ?? '',
          openedNow: this.openCalls.slice(before).map((call) => call.url),
          prevented: event.prevented,
          stopped: event.immediateStopped,
        };
      }
    }
  }

  snapshot(): BrowserSnapshot {
    return {
      routeKey: this.routeKey(),
      isMapsListing: this.isMapsListing(),
      cards: this.document.cards.map((card) => ({
        id: card.mapId,
        href: card.href,
        buttons: card.buttons
          .filter((button) => button.dataset.brdDownloadButton === 'true')
          .map((button) => ({
            downloadUrl: button.dataset.brdDownloadUrl ?? '',
            unavailable: 'data-brd-unavailable' in button.attrs,
            ariaLabel: button.attrs['aria-label'],
          })),
      })),
      pending: [...this.requests.values()]
        .filter((request) => request.state === 'pending')
        .map((request) => ({ id: request.id, routeKey: request.routeKey }))
        .sort((a, b) => a.id - b.id),
      openCalls: this.openCalls.map((call) => call.url),
      historyDepth: this.historyStack.length,
      timerErrors: [...this.timerErrors],
    };
  }
}

const browserHost = host<BrowserProbe, Action, Reply, BrowserSnapshot>({
  open(ctx) {
    if (ctx.bug !== 'does-not-abort') return new BrowserProbe();
    const buggy = SOURCE.replace(
      '    if (state.abortController) {\n      state.abortController.abort();\n      state.abortController = null;\n    }',
      '    if (state.abortController) {\n      state.abortController = null;\n    }',
    );
    if (buggy === SOURCE) throw new Error('planted bug anchor not found');
    return new BrowserProbe(buggy);
  },
  async act(probe, action) {
    return probe.act(action);
  },
  observe(probe) {
    return probe.snapshot();
  },
});

export const suite = test<Action, Model, { browser: typeof browserHost }>({
  id: 'better-rhythia-downloader-routes',
  bug: 'does-not-abort',
  maxSteps: 30,
  hosts: { browser: browserHost },
  state: () => ({ expectedByRoute: {} }),
  choices(w): Choice<Action>[] {
    const snapshot = w.snapshots.browser;
    const actions: Choice<Action>[] = [];
    for (const to of ROUTES) {
      if (snapshot && snapshot.routeKey === to) continue;
      actions.push(choice<Action>({ op: 'goto', to }, 4));
    }
    if (snapshot?.historyDepth && snapshot.historyDepth > 1) {
      actions.push(choice<Action>({ op: 'back' }, 2));
    }
    for (const pending of snapshot?.pending ?? []) {
      actions.push(choice<Action>({ op: 'respond', requestId: pending.id, kind: 'ok' }, 10));
      actions.push(choice<Action>({ op: 'respond', requestId: pending.id, kind: 'http' }, 1));
      actions.push(choice<Action>({ op: 'respond', requestId: pending.id, kind: 'dataError' }, 1));
      actions.push(choice<Action>({ op: 'respond', requestId: pending.id, kind: 'network' }, 1));
    }
    for (const card of snapshot?.cards ?? []) {
      if (card.buttons.length > 0) {
        actions.push(choice<Action>({ op: 'click', cardId: card.id }, 1));
      }
    }
    if (snapshot?.isMapsListing && (snapshot.cards.length > 0 || snapshot.pending.length > 0)) {
      actions.push(choice<Action>({ op: 'rerender' }, 2));
    }
    return actions;
  },
  act(w, action) {
    w.hosts.browser.send(action);
  },
  reply(w, sent, rawReply) {
    const action = (sent as { action: Action }).action;
    const reply = rawReply as Reply;
    expect(reply.op, 'reply-op-matches-action').toEqual(action.op);
    if (reply.op === 'respond' && reply.delivered) {
      if (action.op !== 'respond') return;
      const routeKey = reply.requestRouteKey;
      if (routeKey && action.kind === 'ok') {
        const maps: Record<number, string | null> = {};
        for (const map of MAPS_BY_ROUTE[routeKey as Route] ?? []) maps[map.id] = map.beatmapFile;
        w.state.expectedByRoute[routeKey] = maps;
      }
    }
    if (reply.op === 'click' && reply.clicked) {
      assert(reply.prevented, 'click-prevents-card-navigation');
      assert(reply.stopped, 'click-stops-propagation');
      if (reply.buttonUrl === '') {
        expect(reply.openedNow, 'empty-button-opens-nothing').toEqual([]);
      } else {
        expect(reply.openedNow, 'click-opens-button-download-url').toEqual([reply.buttonUrl]);
      }
    }
  },
  check(w) {
    const snapshot = w.snapshots.browser;
    expect(snapshot.timerErrors, 'no-uncaught-timer-errors').toEqual([]);
    for (const pending of snapshot.pending) {
      assert(
        pending.routeKey === snapshot.routeKey,
        'only-current-route-requests-stay-pending',
      );
    }
    for (const card of snapshot.cards) {
      assert(card.buttons.length <= 1, 'at-most-one-download-button-per-card');
    }
    if (!snapshot.isMapsListing) return;

    const expected = w.state.expectedByRoute[snapshot.routeKey];
    for (const card of snapshot.cards) {
      if (!expected) {
        expect(card.buttons, 'no-button-before-current-route-maps-load').toEqual([]);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(expected, card.id)) {
        expect(card.buttons, 'card-absent-from-route-maps-has-no-button').toEqual([]);
        continue;
      }
      const url = expected[card.id];
      expect(card.buttons.length, 'card-in-route-maps-has-one-button').toEqual(1);
      const button = card.buttons[0]!;
      if (url === null) {
        expect(button.downloadUrl, 'unavailable-map-has-empty-url').toEqual('');
        expect(button.unavailable, 'unavailable-map-marks-button').toEqual(true);
      } else {
        expect(button.downloadUrl, 'button-shows-current-route-download-url').toEqual(url);
        expect(button.unavailable, 'available-map-leaves-button-enabled').toEqual(false);
      }
    }
  },
});
