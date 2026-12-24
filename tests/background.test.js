// @vitest-environment jsdom
//
// The interception, driven end to end against a fake browser. What is under
// test is not "does it redirect" but "does it leave people alone": every case
// where linkward must NOT interrupt is worth more here than the happy path.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

function makeEvent() {
  const fns = [];
  return {
    addListener: (fn) => fns.push(fn),
    hasListener: (fn) => fns.includes(fn),
    /** How many listeners are on it — "any at all" is the question that matters. */
    size: () => fns.length,
    /** Synchronous, for onMessage: the reply comes through sendResponse. */
    emitSync: (...args) => fns.map((fn) => fn(...args)),
    emit: async (...args) => {
      const out = [];
      for (const fn of fns) out.push(await fn(...args));
      return out;
    },
  };
}

function makeArea() {
  const store = {};
  return {
    store,
    get: async (k) => (k in store ? { [k]: store[k] } : {}),
    set: async (o) => Object.assign(store, o),
  };
}

/**
 * A browser, faked as closely as the real ones behave — including the part that
 * matters most here: an OPTIONAL permission that has not been granted means the
 * namespace is not there AT ALL. `chrome.webRequest` is undefined, not an empty
 * object. Modelling it as always-present is what let a whole class of arming
 * bug through: the tests could not tell "registered" from "could not register".
 */
function makeChrome({
  firefox = true,
  granted = true,
  settings = { enabled: true },
  // Both default to present, because both are on every browser linkward
  // supports. The `false` cases are the ones that prove the extension still
  // works — asking exactly as it used to — where they are not.
  windows = true,
  session = true,
  // A peer that is there from the first ping on. The page pings while it is
  // being imported, before a test could put a fake in place.
  sendMessage,
} = {}) {
  const sync = makeArea();
  const local = makeArea();
  sync.store.settings = settings;
  const c = {
    runtime: {
      getURL: (p) => `${firefox ? 'moz' : 'chrome'}-extension://linkward/${p}`,
      // Always there in a real browser. Left out, a reply that should carry a
      // version carries undefined, and the peer printing it shows a nameless
      // build — which is how the missing field went out in the first place.
      getManifest: () => ({ version: '9.9.9' }),
      openOptionsPage: vi.fn(async () => {}),
      // Real one rejects when the tab cannot be made.
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onMessage: makeEvent(),
      // Present on both browsers whatever is granted, and the only way another
      // add-on can ask linkward whether it is also routing.
      onMessageExternal: makeEvent(),
      // Nothing is installed alongside by default: absence is the normal case,
      // and every test that wants a peer says so.
      sendMessage: sendMessage ?? vi.fn(async () => undefined),
      // The native helper. Absent by default, because that is the normal case:
      // a Firefox extension cannot start an application, and the helper is a
      // separate install most profiles will never have.
      sendNativeMessage: vi.fn(async () => {
        throw new Error('no such native application');
      }),
    },
    action: { onClicked: makeEvent() },
    // storage.session is where the focus state outlives an event page that the
    // browser is free to tear down between the focus change and the tab that
    // follows it.
    // `session` may also be an area a test hands in: storage.session outlives a
    // run of the event page, so the tests that start the page twice share one.
    storage: {
      sync,
      local,
      onChanged: makeEvent(),
      ...(session ? { session: session === true ? makeArea() : session } : {}),
    },
    permissions: { contains: vi.fn(async () => granted), onAdded: makeEvent() },
    tabs: {
      onCreated: makeEvent(),
      onRemoved: makeEvent(),
      create: vi.fn(async () => ({ id: 42 })),
      remove: vi.fn(async () => {}),
      update: vi.fn(async () => ({})),
    },
  };
  if (windows) {
    // Needs no permission on either browser, which is why it can be relied on
    // while everything else here is still off.
    c.windows = {
      onFocusChanged: makeEvent(),
      getLastFocused: vi.fn(async () => ({ id: 1, focused: true })),
    };
  }
  if (granted) {
    if (firefox) c.webRequest = { onBeforeRequest: makeEvent() };
    // onCommitted, not onBeforeNavigate: it is the only event that carries
    // transitionType, and without it the Chrome build is back to guessing
    // whether a new tab came from another application or from the address bar.
    else c.webNavigation = { onCommitted: makeEvent() };
  }
  return c;
}

/**
 * One committed navigation on the Chrome build.
 *
 * `transitionType` defaults to `link`, which is what a hand-off from another
 * application looks like — and byte for byte what a click on a page looks like
 * too, which is why the rest of the exclusions still have to do their work.
 */
async function navigated(c, over = {}) {
  await c.webNavigation.onCommitted.emit({
    frameId: 0,
    tabId: 7,
    url: 'https://example.com/doc',
    transitionType: 'link',
    transitionQualifiers: [],
    ...over,
  });
  await settle();
}

async function boot(options) {
  globalThis.chrome = makeChrome(options);
  vi.resetModules();
  await import('../src/background.js');
  await settle();
  return globalThis.chrome;
}

async function settle(times = 6) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** What a Firefox blocking listener answered for one request. */
async function ask(c, details) {
  const [answer] = await c.webRequest.onBeforeRequest.emit({
    type: 'main_frame',
    url: 'https://example.com/doc',
    tabId: 7,
    ...details,
  });
  return answer;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.chrome;
  delete globalThis.browser;
});

describe('arming', () => {
  it('registers nothing when the browser has not granted the permission', async () => {
    // Without it there is no chrome.webRequest to add to. The extension must
    // come up anyway rather than throwing on load — a background page that
    // dies at import takes every other listener with it.
    const c = await boot({ granted: false });
    expect(c.webRequest).toBeUndefined();
    await c.tabs.onCreated.emit({ id: 7 });
  });

  it('registers WITHOUT waiting for anything, or the event page can never wake', async () => {
    // The MV3 background is an event page: the browser only restarts it for
    // listeners added on the first, synchronous run. One added after an await —
    // on a permission check, say — is invisible to that machinery, so the
    // moment the page idles out every link opens straight through, silently.
    //
    // The permission check here NEVER settles. Any implementation that waits
    // for one registers nothing, which is exactly the bug this pins down.
    const c = makeChrome({ granted: true });
    c.permissions.contains = () => new Promise(() => {});
    globalThis.chrome = c;
    vi.resetModules();
    await import('../src/background.js');
    await settle();
    expect(c.webRequest.onBeforeRequest.size()).toBe(1);
  });

  it('does the same on Chrome, where the worker is stopped even more eagerly', async () => {
    const c = makeChrome({ firefox: false, granted: true });
    c.permissions.contains = () => new Promise(() => {});
    globalThis.chrome = c;
    vi.resetModules();
    await import('../src/background.js');
    await settle();
    expect(c.webNavigation.onCommitted.size()).toBe(1);
  });

  it('arms as soon as the permission arrives, without a restart', async () => {
    // The order a real install goes in: load with nothing, then the user ticks
    // the box. Nothing reloads the background page at that point.
    const c = await boot({ granted: false });
    c.webRequest = { onBeforeRequest: makeEvent() };
    await c.permissions.onAdded.emit({ origins: ['<all_urls>'] });
    await settle();
    expect(c.webRequest.onBeforeRequest.size()).toBe(1);
  });

  it('does not register the same listener twice', async () => {
    // arm() runs on load, on install, on startup and on every permission
    // change. Two listeners would answer the same blocking request twice.
    const c = await boot();
    await c.runtime.onInstalled.emit({ reason: 'update' });
    await c.runtime.onStartup.emit();
    await c.permissions.onAdded.emit({});
    await settle();
    expect(c.webRequest.onBeforeRequest.size()).toBe(1);
  });

  it('uses blocking webRequest on Firefox and webNavigation on Chrome', async () => {
    const ff = await boot({ firefox: true });
    await ff.tabs.onCreated.emit({ id: 7 });
    expect(await ask(ff, {})).toEqual({
      redirectUrl: expect.stringContaining('moz-extension://linkward/pick/pick.html'),
    });

    const cr = await boot({ firefox: false });
    await cr.tabs.onCreated.emit({ id: 7 });
    await navigated(cr);
    expect(cr.tabs.update).toHaveBeenCalledWith(7, {
      url: expect.stringContaining('chrome-extension://linkward/pick/pick.html'),
    });
  });
});

describe('when it must leave you alone', () => {
  it('does nothing while the feature is off', async () => {
    const c = await boot({ settings: { enabled: false } });
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });

  it('does nothing for a link clicked on a page', async () => {
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, { originUrl: 'https://news.example/' })).toEqual({});
  });

  it('does nothing for a tab a page opened', async () => {
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 7, openerTabId: 3 });
    expect(await ask(c, {})).toEqual({});
  });

  it('does nothing for a host on the never-ask list', async () => {
    const c = await boot({ settings: { enabled: true, neverAsk: ['example.com'] } });
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });

  it('asks once per tab, not for everything the user then browses to', async () => {
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
    // Second navigation in the same tab: the user is browsing now.
    expect(await ask(c, { url: 'https://elsewhere.example/' })).toEqual({});
  });

  it('forgets a tab that closed, so its id cannot be reused into a prompt', async () => {
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 7 });
    await c.tabs.onRemoved.emit(7);
    expect(await ask(c, {})).toEqual({});
  });

  it('does not intercept the tab the picker itself opened', async () => {
    // Otherwise the answer is intercepted straight back into the question.
    const c = await boot();
    await c.runtime.onMessage.emit({ type: 'linkward:opened', tabId: 7 });
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });
});

describe('what it hands to the picker', () => {
  it('passes the URL as a parameter, not as a path', async () => {
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 7 });
    const { redirectUrl } = await ask(c, { url: 'https://example.com/a?b=1#c' });
    expect(new URL(redirectUrl).searchParams.get('url')).toBe('https://example.com/a?b=1#c');
  });
});

describe('the first thing it does after being installed', () => {
  it('opens its own settings page, because nothing works until someone does', async () => {
    // Every permission this needs is granted on a click, so a fresh install is
    // inert. A link opening exactly as it always did reads as broken, and
    // nobody goes hunting for the settings of an extension that has never
    // visibly done anything.
    const c = await boot();
    await c.runtime.onInstalled.emit({ reason: 'install' });
    expect(c.runtime.openOptionsPage).toHaveBeenCalled();
  });

  it('does not reopen it on an update or a browser restart', async () => {
    // Reopening a settings tab behind someone's back on every auto-update is
    // how an extension gets uninstalled.
    const c = await boot();
    await c.runtime.onInstalled.emit({ reason: 'update' });
    await c.runtime.onStartup.emit();
    expect(c.runtime.openOptionsPage).not.toHaveBeenCalled();
  });

  it('still arms the listener when it was an update', async () => {
    const c = await boot({ settings: { enabled: true } });
    await c.runtime.onInstalled.emit({ reason: 'update' });
    expect(c.webRequest.onBeforeRequest.hasListener).toBeTruthy();
    await c.tabs.onCreated.emit({ id: 7 });
    const answer = await ask(c, {});
    expect(answer.redirectUrl).toContain('pick/pick.html');
  });
});

describe('a host the user already answered for', () => {
  const WORK = 'firefox-container-2';

  async function withRule(rule, containers = [{ cookieStoreId: WORK, name: 'Work' }]) {
    const c = await boot({ settings: { enabled: true } });
    c.storage.sync.store.rules = { 'example.com': rule };
    globalThis.browser = { contextualIdentities: { query: async () => containers } };
    c.tabs.create = vi.fn(async () => ({ id: 42 }));
    c.tabs.remove = vi.fn(async () => {});
    return c;
  }

  it('opens it in the remembered container without asking again', async () => {
    // Until now this was a promise the tick box made and nothing kept: the rule
    // was written and never read back.
    const c = await withRule({ container: 'Work', cookieStoreId: WORK });
    await c.tabs.onCreated.emit({ id: 7 });
    const answer = await ask(c, {});
    // Cancelled, not redirected: a redirect cannot move a tab into another
    // cookie store, so the page would load in the wrong one first.
    expect(answer).toEqual({ cancel: true });
    await settle(20);
    expect(c.tabs.create).toHaveBeenCalledWith({
      url: 'https://example.com/doc',
      active: true,
      cookieStoreId: WORK,
    });
    expect(c.tabs.remove).toHaveBeenCalledWith(7);
  });

  it('does not intercept the tab it just opened itself', async () => {
    // The new tab has no opener, exactly like an external one. Without the
    // claim staked before tabs.create resolves, linkward asks about its own
    // answer, opens another tab, and does it again.
    const c = await withRule({ container: 'Work', cookieStoreId: WORK });
    await c.tabs.onCreated.emit({ id: 7 });
    await ask(c, {});
    await Promise.resolve();
    await c.tabs.onCreated.emit({ id: 42 });
    expect(await ask(c, { tabId: 42 })).toEqual({});
  });

  it('lets the request run when the answer was "no container"', async () => {
    // '' is an answer, not a missing one. Cancelling and reopening here would
    // be a pointless round trip through a new tab.
    const c = await withRule({ container: null, cookieStoreId: '', plain: true });
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
    expect(c.tabs.create).not.toHaveBeenCalled();
  });

  it('asks again when the container the rule names is gone', async () => {
    // Renamed, deleted, or a rule synced from another machine. Opening some
    // other container instead is the one thing this extension must never do.
    const c = await withRule({ container: 'Admin', cookieStoreId: 'firefox-container-9' });
    await c.tabs.onCreated.emit({ id: 7 });
    const answer = await ask(c, {});
    expect(answer.redirectUrl).toContain('pick/pick.html');
    expect(c.tabs.create).not.toHaveBeenCalled();
  });

  it('does not apply one host’s rule to another host', async () => {
    const c = await withRule({ container: 'Work', cookieStoreId: WORK });
    await c.tabs.onCreated.emit({ id: 7 });
    const answer = await ask(c, { url: 'https://elsewhere.example/x' });
    expect(answer.redirectUrl).toContain('pick/pick.html');
  });
});

describe('the same, on Chrome', () => {
  /** Chrome answers by turning the tab around; there is nothing to cancel. */
  const navigate = (c, url = 'https://example.com/doc', tabId = 7) => navigated(c, { url, tabId });

  it('never opens a container, because Chrome has none to open', async () => {
    // A rule synced from Firefox names a container this browser cannot produce.
    // Acting on it half way — opening the link plainly and calling it done —
    // would put a work session in a personal profile without a word.
    const c = await boot({ firefox: false, settings: { enabled: true } });
    c.storage.sync.store.rules = {
      'example.com': { container: 'Work', cookieStoreId: 'firefox-container-2' },
    };
    await c.tabs.onCreated.emit({ id: 7 });
    await navigate(c);
    expect(c.tabs.create).not.toHaveBeenCalled();
    expect(c.tabs.update).toHaveBeenCalledWith(7, {
      url: expect.stringContaining('pick/pick.html'),
    });
  });

  it('honours "no container", which is the one rule Chrome can keep', async () => {
    const c = await boot({ firefox: false, settings: { enabled: true } });
    c.storage.sync.store.rules = {
      'example.com': { container: null, cookieStoreId: '', plain: true },
    };
    await c.tabs.onCreated.emit({ id: 7 });
    await navigate(c);
    // Left alone: the navigation Chrome already started IS the answer.
    expect(c.tabs.update).not.toHaveBeenCalled();
    expect(c.tabs.create).not.toHaveBeenCalled();
  });

  it('ignores a sub-frame, which is not a link anybody handed the browser', async () => {
    const c = await boot({ firefox: false, settings: { enabled: true } });
    await c.tabs.onCreated.emit({ id: 7 });
    await navigated(c, { frameId: 3, url: 'https://ads.example/frame' });
    expect(c.tabs.update).not.toHaveBeenCalled();
  });

  it('leaves the never-ask list alone on Chrome too', async () => {
    const c = await boot({
      firefox: false,
      settings: { enabled: true, neverAsk: ['example.com'] },
    });
    await c.tabs.onCreated.emit({ id: 7 });
    await navigate(c);
    expect(c.tabs.update).not.toHaveBeenCalled();
  });

  it('asks once per tab on Chrome as well', async () => {
    const c = await boot({ firefox: false, settings: { enabled: true } });
    await c.tabs.onCreated.emit({ id: 7 });
    await navigate(c);
    expect(c.tabs.update).toHaveBeenCalledTimes(1);
    await navigate(c, 'https://elsewhere.example/');
    expect(c.tabs.update).toHaveBeenCalledTimes(1);
  });
});

describe('the two failures that leave somebody with the wrong window', () => {
  const WORK = 'firefox-container-2';

  it('does not put a picker on top of a page that opened perfectly well', async () => {
    // Closing the old tab is tidying up. If it fails — and it does, when the
    // tab is already gone — the link is STILL open in the right container, and
    // reaching for the picker at that point hands the user two tabs and a
    // question they already answered.
    const c = await boot({ settings: { enabled: true } });
    c.storage.sync.store.rules = { 'example.com': { container: 'Work', cookieStoreId: WORK } };
    globalThis.browser = {
      contextualIdentities: { query: async () => [{ cookieStoreId: WORK, name: 'Work' }] },
    };
    c.tabs.remove = vi.fn(async () => {
      throw new Error('No tab with id 7');
    });
    await c.tabs.onCreated.emit({ id: 7 });
    await ask(c, {});
    await settle(20);
    expect(c.tabs.create).toHaveBeenCalled();
    expect(c.tabs.update).not.toHaveBeenCalled();
  });

  it('un-flags the tab the picker opened, not just marks it as ours', async () => {
    // tabs.onCreated fires first and flags the new tab a candidate; the
    // picker's message arrives after. `ours` is only read at creation time, so
    // marking it there and then is too late — the flag is what the
    // interception reads, and it has to go.
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 9 });
    await c.runtime.onMessage.emit({ type: 'linkward:opened', tabId: 9 });
    expect(await ask(c, { tabId: 9 })).toEqual({});
  });
});

describe('opening in a remembered container, when it goes wrong', () => {
  const WORK = 'firefox-container-2';

  async function pinned(create) {
    const c = await boot({ settings: { enabled: true } });
    c.storage.sync.store.rules = { 'example.com': { container: 'Work', cookieStoreId: WORK } };
    globalThis.browser = {
      contextualIdentities: { query: async () => [{ cookieStoreId: WORK, name: 'Work' }] },
    };
    c.tabs.create = create;
    return c;
  }

  it('falls back to the picker when the container went in the meantime', async () => {
    // Deleted between resolving the rule and acting on it. The original request
    // is already cancelled, so doing nothing leaves a blank tab and no reason.
    const c = await pinned(
      vi.fn(async () => {
        throw new Error('No cookie store exists with ID firefox-container-2');
      }),
    );
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({ cancel: true });
    await settle(20);
    expect(c.tabs.update).toHaveBeenCalledWith(7, {
      url: expect.stringContaining('pick/pick.html'),
    });
  });

  it('claims the new tab even when it appears before create has returned', async () => {
    // The ordinary case in Firefox: onCreated fires first. Without the claim
    // staked up front, the tab is flagged a candidate and linkward asks about
    // the answer it just gave.
    const c = await pinned(
      vi.fn(async ({ url }) => {
        await c.tabs.onCreated.emit({ id: 42, url });
        return { id: 42 };
      }),
    );
    await c.tabs.onCreated.emit({ id: 7 });
    await ask(c, {});
    await settle(20);
    expect(await ask(c, { tabId: 42 })).toEqual({});
  });

  it('does not let a spent claim swallow the next external link', async () => {
    // The claim is dropped once the id is known, and it only ever matched the
    // address we opened. Left standing, the very next tab from another
    // application would be taken for one of ours and never asked about.
    const c = await pinned(vi.fn(async () => ({ id: 42 })));
    await c.tabs.onCreated.emit({ id: 7 });
    await ask(c, {});
    await settle(20);
    await c.tabs.onCreated.emit({ id: 99, url: 'https://elsewhere.example/' });
    const answer = await ask(c, { tabId: 99, url: 'https://elsewhere.example/' });
    expect(answer.redirectUrl).toContain('pick/pick.html');
  });
});

describe('two remembered links arriving at once', () => {
  const WORK = 'firefox-container-2';

  it('does not let one opening cancel the other, or swallow a third link', async () => {
    // Both stake a claim before tabs.create resolves. A shared counter got both
    // halves wrong: the first to finish cancelled the second's claim, and while
    // either was in flight ANY new tab was taken for ours — including a link
    // somebody had just clicked in another application.
    const c = await boot({ settings: { enabled: true } });
    c.storage.sync.store.rules = {
      'example.com': { container: 'Work', cookieStoreId: WORK },
      'other.example': { container: 'Work', cookieStoreId: WORK },
    };
    globalThis.browser = {
      contextualIdentities: { query: async () => [{ cookieStoreId: WORK, name: 'Work' }] },
    };
    const held = [];
    let next = 100;
    c.tabs.create = vi.fn(
      ({ url }) => new Promise((resolve) => held.push({ url, go: () => resolve({ id: next++ }) })),
    );

    await c.tabs.onCreated.emit({ id: 7 });
    await ask(c, { tabId: 7 });
    await c.tabs.onCreated.emit({ id: 8 });
    await ask(c, { tabId: 8, url: 'https://other.example/x' });
    await settle();
    expect(held).toHaveLength(2);

    // A third tab, from another application, while both are still in flight.
    // It is nothing to do with either address, so it must still be asked about.
    await c.tabs.onCreated.emit({ id: 50, url: 'https://stranger.example/' });
    const stranger = await ask(c, { tabId: 50, url: 'https://stranger.example/' });
    expect(stranger.redirectUrl).toContain('pick/pick.html');

    // The first finishes; the second's claim must survive it.
    held[0].go();
    await settle(20);
    await c.tabs.onCreated.emit({ id: 101, url: held[1].url });
    held[1].go();
    await settle(20);
    expect(await ask(c, { tabId: 101, url: held[1].url })).toEqual({});
  });
});

describe('two pages changing the remembered hosts at once', () => {
  /** What a page sends; the background is the only thing that writes. */
  const ask = (c, msg) =>
    new Promise((resolve) => {
      const [answer] = c.runtime.onMessage.emitSync(msg, {}, resolve);
      return answer;
    });

  it('does not lose a host when the picker and the settings page overlap', async () => {
    // Every change is read-modify-write over one object. Without a single
    // writer, the later write lands on a map read before the earlier one, and
    // a host somebody pinned a second ago is gone — silently, which is the
    // worst way for this particular thing to fail.
    const c = await boot();
    await Promise.all([
      ask(c, { type: 'linkward:rules:set', host: 'a.test', rule: { container: 'Work' } }),
      ask(c, { type: 'linkward:rules:set', host: 'b.test', rule: { container: 'Home' } }),
      ask(c, { type: 'linkward:rules:set', host: 'c.test', rule: { container: 'Work' } }),
    ]);
    expect(Object.keys(c.storage.sync.store.rules).sort()).toEqual(['a.test', 'b.test', 'c.test']);
  });

  it('keeps serving the next write after one of them fails', async () => {
    // A rejection left on the chain would make every later write reject with
    // somebody else's error, which is a worse bug than the one being fixed.
    const c = await boot();
    const real = c.storage.sync.set;
    let first = true;
    c.storage.sync.set = async (o) => {
      if (first) {
        first = false;
        throw new Error('quota exceeded');
      }
      return real(o);
    };
    const failed = await ask(c, {
      type: 'linkward:rules:set',
      host: 'a.test',
      rule: { container: 'Work' },
    });
    expect(failed.error).toMatch(/quota exceeded/);
    const ok = await ask(c, {
      type: 'linkward:rules:set',
      host: 'b.test',
      rule: { container: 'Home' },
    });
    expect(ok.error).toBeUndefined();
    expect(Object.keys(ok.rules)).toEqual(['b.test']);
  });

  it('tells the page the reason instead of answering nothing', async () => {
    // Without keeping the message channel open the caller gets undefined and
    // reports success over a write that may never have happened.
    const c = await boot();
    const answer = await ask(c, { type: 'linkward:rules:set', host: '', rule: null });
    expect(answer).toBeDefined();
  });

  it('leaves messages that are not about rules to the other listener', async () => {
    const c = await boot();
    await c.runtime.onMessage.emit({ type: 'linkward:opened', tabId: 7 });
    expect(c.storage.sync.store.rules).toBeUndefined();
  });
});

describe('typing in the address bar', () => {
  it('is not interrupted, whatever the browser calls its own new tab', async () => {
    // Reported from Vivaldi: open a tab, type a search, and linkward asked
    // where "it" should open. The tab was a candidate because Vivaldi's start
    // page was not on a hard-coded list of four names.
    for (const url of ['chrome://vivaldi-webui/startpage', 'about:newtab', 'edge://newtab/']) {
      const c = await boot();
      await c.tabs.onCreated.emit({ id: 7, url });
      expect(await ask(c, { url: 'https://duckduckgo.com/?q=linkward' })).toEqual({});
    }
  });

  it('still asks about a tab that arrived carrying a link', async () => {
    const c = await boot();
    await c.tabs.onCreated.emit({ id: 7, url: 'https://example.com/doc' });
    const answer = await ask(c, {});
    expect(answer.redirectUrl).toContain('pick/pick.html');
  });
});

describe('a bookmark, or an address typed into a new tab', () => {
  // Reported twice, on the Chrome build: opening a bookmark, and pasting an
  // address, both got the picker. To webRequest and webNavigation they are the
  // same event as a link handed over by Slack — new tab, http(s) address, no
  // opener, navigating within seconds — and `transitionType`, the field that
  // names them, only exists on onCommitted, after the request has gone.
  //
  // The two builds answer it differently now, each with the best evidence its
  // browser offers. Chromium's answers are in the describe below this one;
  // these are the Firefox ones, where nothing before the request says how a
  // navigation started, so it asks who brought the browser to the front.

  /** The browser has been in front, untouched, for `ms`. */
  async function inFrontFor(c, ms) {
    await c.windows.onFocusChanged.emit(1);
    await settle();
    vi.advanceTimersByTime(ms);
  }

  /** The user was in another application, clicked a link, the browser came up. */
  async function handedOver(c, awayFor = 30_000) {
    await c.windows.onFocusChanged.emit(-1);
    await settle();
    vi.advanceTimersByTime(awayFor);
    await c.windows.onFocusChanged.emit(1);
    await settle();
  }

  it('is left alone on Firefox', async () => {
    const c = await boot();
    await inFrontFor(c, 30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });

  it('does not spend a service worker wake-up on focus, where nothing reads it', async () => {
    // Every listener is one the browser starts the background page FOR. On
    // Chromium the transition answers this outright, so a focus listener there
    // would wake a service worker on every switch between applications to
    // record something nothing looks at.
    const c = await boot({ firefox: false });
    expect(c.windows.onFocusChanged.size()).toBe(0);
    const ff = await boot({ firefox: true });
    expect(ff.windows.onFocusChanged.size()).toBe(1);
  });

  it('does not stop a real hand-off being asked about, on Firefox', async () => {
    // The half that must not break. The browser was behind Slack, the OS raised
    // it, and the tab arrived in the same breath.
    const c = await boot();
    await handedOver(c);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
  });

  it('still asks for a link that arrives while the browser stays in the background', async () => {
    // `open -g`, a script, a notification. The browser never came to the front,
    // so nobody clicked anything in it.
    const c = await boot();
    await c.windows.onFocusChanged.emit(-1);
    await settle();
    vi.advanceTimersByTime(30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
  });

  it('still asks while the browser has only just come to the front', async () => {
    // The grace period. Nothing orders the focus event against the tab, and on
    // a browser that had to start there are a few hundred milliseconds between
    // them.
    const c = await boot();
    await handedOver(c);
    vi.advanceTimersByTime(1400);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
  });

  it('stops asking once the browser has been in front longer than that', async () => {
    const c = await boot();
    await handedOver(c);
    vi.advanceTimersByTime(1600);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });

  it('does not open a remembered container for a bookmark either', async () => {
    // The check runs BEFORE the rules are read: a bookmark for a host pinned to
    // a container must not be cancelled and reopened, because the browser is
    // already doing the right thing with it.
    const c = await boot({ settings: { enabled: true } });
    c.storage.sync.store.rules = {
      'example.com': { container: 'Work', cookieStoreId: 'firefox-container-2' },
    };
    globalThis.browser = {
      contextualIdentities: {
        query: async () => [{ cookieStoreId: 'firefox-container-2', name: 'Work' }],
      },
    };
    await inFrontFor(c, 30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
    await settle(20);
    expect(c.tabs.create).not.toHaveBeenCalled();
    expect(c.tabs.remove).not.toHaveBeenCalled();
  });

  it('spends the tab flag anyway, so the next navigation is not reconsidered', async () => {
    // A tab that has been decided about is decided about, whichever way it
    // went. Leaving the flag would give the same tab a second chance for the
    // rest of the freshness window.
    const c = await boot();
    await inFrontFor(c, 30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
    // Straight after: the browser is still in front, so this would be skipped
    // for that reason too. Ask as the hand-off case instead, which would
    // otherwise be asked about.
    await handedOver(c);
    expect(await ask(c, { url: 'https://elsewhere.example/' })).toEqual({});
  });

  it('asks about everything again when the setting says to', async () => {
    // For people who would rather be interrupted than miss one. Off by default.
    const c = await boot({ settings: { enabled: true, askInternal: true } });
    await inFrontFor(c, 30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
  });

  it('treats a stored non-boolean as off, not as on', async () => {
    // Settings come off disk and can hold anything. The string "false" is
    // truthy, and coercing it would switch the interception back on for every
    // bookmark somebody has.
    const c = await boot({ settings: { enabled: true, askInternal: 'false' } });
    await inFrontFor(c, 30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });
});

describe('on Chromium, where the browser says how the navigation started', () => {
  // Reported from Vivaldi, after the focus proxy had already shipped: copy a
  // link somewhere, switch to the browser, paste it into the address bar — and
  // linkward asked. It could not have done otherwise. That is a tab created a
  // second after the browser came to the front, which is precisely what a
  // hand-off looks like from outside, so no amount of tuning separates them.
  //
  // onCommitted carries transitionType and transitionQualifiers, and with those
  // it is not a guess. The price is that the navigation has committed by then
  // and the page can flash — which on this browser costs little, because MV3
  // removed blocking webRequest and nothing here could hold the request anyway.

  const asked = (c) => c.tabs.update.mock.calls.length > 0;

  async function commit(over) {
    const c = await boot({ firefox: false });
    await c.tabs.onCreated.emit({ id: 7 });
    await navigated(c, over);
    return c;
  }

  it('leaves a pasted address alone', async () => {
    // THE report. `typed` is what Chromium calls a URL entered in the address
    // bar, pasted or keyed in.
    expect(asked(await commit({ transitionType: 'typed' }))).toBe(false);
  });

  it('leaves it alone even when the address bar resolved it to a link', async () => {
    // Paste something the omnibox recognises from history and the type can come
    // back as `link` with the qualifier set instead. The qualifier is the
    // reliable half, so it is checked first.
    const c = await commit({
      transitionType: 'link',
      transitionQualifiers: ['from_address_bar'],
    });
    expect(asked(c)).toBe(false);
  });

  it.each(['auto_bookmark', 'generated', 'keyword', 'keyword_generated', 'reload', 'start_page'])(
    'leaves %s alone',
    async (transitionType) => {
      expect(asked(await commit({ transitionType }))).toBe(false);
    },
  );

  it('still asks for a link, which is what a hand-off looks like', async () => {
    // The half that must not break. `link` is what another application's
    // hand-off produces — and a click on a page, which the opener and freshness
    // rules are there to remove.
    expect(asked(await commit({ transitionType: 'link' }))).toBe(true);
  });

  it('still asks for a transition it has never heard of', async () => {
    // The list names what to EXCLUDE. A Chromium that invents a new type leaves
    // linkward asking, exactly as it does today — rather than going quiet on a
    // string nobody has looked at.
    expect(asked(await commit({ transitionType: 'teleported' }))).toBe(true);
  });

  it('asks about all of them when the setting says to', async () => {
    const c = await boot({ firefox: false, settings: { enabled: true, askInternal: true } });
    await c.tabs.onCreated.emit({ id: 7 });
    await navigated(c, { transitionType: 'typed' });
    expect(asked(c)).toBe(true);
  });

  it('does not read the focus state at all', async () => {
    // The browser has already answered. Layering the proxy on top could only
    // suppress a hand-off Chromium had just named as one.
    const c = await boot({ firefox: false });
    await c.windows.onFocusChanged.emit(1);
    await settle();
    vi.advanceTimersByTime(30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    await navigated(c, { transitionType: 'link' });
    expect(asked(c)).toBe(true);
  });

  it('does not reconsider a tab it has already left alone', async () => {
    const c = await commit({ transitionType: 'typed' });
    await navigated(c, { transitionType: 'link', url: 'https://elsewhere.example/' });
    expect(asked(c)).toBe(false);
  });
});

describe('when the browser cannot say who brought it to the front', () => {
  // Every one of these has the same answer: behave exactly as linkward did
  // before the rule existed. Guessing "somebody clicked a bookmark" from a
  // missing answer would silently stop the extension doing its job.

  it('asks as it always did when there is no windows API', async () => {
    const c = await boot({ windows: false });
    vi.advanceTimersByTime(30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
  });

  it('does not throw on load when there is no windows API', async () => {
    const c = await boot({ windows: false });
    expect(c.webRequest.onBeforeRequest.size()).toBe(1);
  });

  it('asks as it always did when the browser will not say', async () => {
    const c = makeChrome();
    c.windows.getLastFocused = vi.fn(async () => {
      throw new Error('no windows');
    });
    globalThis.chrome = c;
    vi.resetModules();
    await import('../src/background.js');
    await settle();
    vi.advanceTimersByTime(30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toHaveProperty('redirectUrl');
  });
});

describe('across a background page that was torn down and started again', () => {
  // The MV3 background is an event page: the browser stops it when it is idle
  // and starts it again for whatever it listens for. A focus change and the tab
  // that follows it are two separate wake-ups, so a plain variable between them
  // is gone — which would leave the focus state unknown on almost every
  // navigation and the whole rule inert.

  /** A new run of the background, over the storage the browser kept. */
  async function restart(c, over = {}) {
    const next = makeChrome({ settings: c.storage.sync.store.settings, ...over });
    next.storage.sync = c.storage.sync;
    next.storage.local = c.storage.local;
    if (c.storage.session) next.storage.session = c.storage.session;
    globalThis.chrome = next;
    vi.resetModules();
    await import('../src/background.js');
    await settle();
    return next;
  }

  it('still knows the browser had been in front, so a bookmark is left alone', async () => {
    const c = await boot();
    await c.windows.onFocusChanged.emit(1);
    await settle();
    vi.advanceTimersByTime(30_000);

    const next = await restart(c);
    await next.tabs.onCreated.emit({ id: 7 });
    expect(await ask(next, {})).toEqual({});
  });

  it('still asks about a hand-off that arrives after one', async () => {
    const c = await boot();
    await c.windows.onFocusChanged.emit(-1);
    await settle();
    vi.advanceTimersByTime(30_000);

    const next = await restart(c);
    await next.windows.onFocusChanged.emit(1);
    await settle();
    await next.tabs.onCreated.emit({ id: 7 });
    expect(await ask(next, {})).toHaveProperty('redirectUrl');
  });

  it('goes back to asking when there is nowhere for the state to survive', async () => {
    // No storage.session: the number lives only as long as this run of the
    // event page. The degradation is that linkward asks, which is what it did
    // before any of this — never that it stays quiet on a guess.
    const c = await boot({ session: false });
    await c.windows.onFocusChanged.emit(1);
    await settle();
    vi.advanceTimersByTime(30_000);
    expect(c.storage.session).toBeUndefined();

    const next = await restart(c, { session: false });
    await next.tabs.onCreated.emit({ id: 7 });
    expect(await ask(next, {})).toHaveProperty('redirectUrl');
  });

  it('remembers within one run of the event page even then', async () => {
    // The common case is a focus change and a tab in the same wake-up, and the
    // in-memory half covers it with no storage at all.
    const c = await boot({ session: false });
    await c.windows.onFocusChanged.emit(1);
    await settle();
    vi.advanceTimersByTime(30_000);
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });
});

describe('arming the focus listener', () => {
  it('registers it synchronously, like everything else here', async () => {
    // Same event-page rule: a listener added after an await is not one the
    // browser can start the background page for, so the focus state would stop
    // being recorded the moment the page idled out — and every bookmark would
    // be asked about again.
    const c = makeChrome({ granted: true });
    c.permissions.contains = () => new Promise(() => {});
    globalThis.chrome = c;
    vi.resetModules();
    await import('../src/background.js');
    await settle();
    expect(c.windows.onFocusChanged.size()).toBe(1);
  });

  it('registers it even with no permissions granted, because it needs none', async () => {
    const c = await boot({ granted: false });
    expect(c.windows.onFocusChanged.size()).toBe(1);
  });

  it('does not register it twice', async () => {
    // arm() runs on load, on install, on startup and on every permission change.
    const c = await boot();
    await c.runtime.onInstalled.emit({ reason: 'update' });
    await c.runtime.onStartup.emit();
    await c.permissions.onAdded.emit({});
    await settle();
    expect(c.windows.onFocusChanged.size()).toBe(1);
  });

  it('does not restart the clock every time the background page wakes up', async () => {
    // arm() seeds the focus state, and it runs on every wake-up. Seeding over a
    // real value would make the browser look freshly raised several times a
    // minute, which is the bug this whole change is about.
    const c = await boot();
    await c.windows.onFocusChanged.emit(1);
    await settle();
    vi.advanceTimersByTime(30_000);
    await c.runtime.onStartup.emit();
    await c.permissions.onAdded.emit({});
    await settle();
    await c.tabs.onCreated.emit({ id: 7 });
    expect(await ask(c, {})).toEqual({});
  });
});

describe('the toolbar button', () => {
  it('opens the settings in a tab, not in a popup', async () => {
    // A popup is a few hundred pixels wide. This page has a list of remembered
    // hosts, a dropdown, a textarea and an import/export row, and in a popup
    // every one of them folds into a column too narrow to read.
    const c = await boot();
    await c.action.onClicked.emit({ id: 1 });
    expect(c.runtime.openOptionsPage).toHaveBeenCalled();
  });
});

describe('when something else is also deciding where links open', () => {
  // Two add-ons that both hold a blocking listener both get the same request, and
  // when both take it the browser carries out both: one click, two tabs. Neither
  // can see the other, so it has to be asked — see src/lib/census.js.
  const COMMANDER = 'container-commander@sapn95.github.io';
  const WORK_RULE = { container: 'Work', cookieStoreId: 'firefox-container-2' };

  /** Make one peer answer a ping, and every other id answer nothing. */
  function peerRoutes(c, routes, over = {}) {
    c.runtime.sendMessage = vi.fn(async (id, msg) => {
      if (id !== COMMANDER || msg?.type !== 'cc:ping') return undefined;
      return {
        id: COMMANDER,
        name: 'container commander',
        version: '0.5.2',
        routing: true,
        routes,
        ...over,
      };
    });
  }

  /** What the settings page gets back when it asks. */
  async function census(c) {
    let answer;
    c.runtime.onMessage.emitSync({ type: 'linkward:peers' }, {}, (r) => {
      answer = r;
    });
    await settle(30);
    return answer;
  }

  /** What a peer gets back when it pings linkward. */
  async function pinged(c, sender = { id: COMMANDER }) {
    let answer;
    c.runtime.onMessageExternal.emitSync({ type: 'cc:ping' }, sender, (r) => {
      answer = r;
    });
    await settle(30);
    return answer;
  }

  it('answers a peer with what it is really doing', async () => {
    const c = await boot();
    c.storage.sync.store.rules = { 'docs.example.com': WORK_RULE };
    expect(await pinged(c)).toMatchObject({
      name: 'linkward',
      routing: true,
      routes: ['docs.example.com'],
    });
  });

  it('answers "not routing" while it is switched off', async () => {
    // A peer must not warn about linkward for a listener that is holding nothing.
    const c = await boot({ settings: { enabled: false } });
    c.storage.sync.store.rules = { 'docs.example.com': WORK_RULE };
    expect(await pinged(c)).toMatchObject({ routing: false, routes: [] });
  });

  it('answers "not routing" when the access was handed back behind our back', async () => {
    // The switch says on, `<all_urls>` is gone, and nothing is registered. That
    // state already fooled this extension's own settings page once.
    const c = await boot();
    c.permissions.contains = vi.fn(async () => false);
    expect(await pinged(c)).toMatchObject({ routing: false });
  });

  it('leaves out a host the never-ask list already releases', async () => {
    // The fix the warning points at, end to end: the hosts go on the never-ask
    // list and the rules stay. shouldAsk releases an excluded host before it
    // consults a rule, so linkward decides nothing about it and must not claim to
    // — otherwise the warning outlives the fix it asked for, on both pages.
    const c = await boot({ settings: { enabled: true, neverAsk: ['docs.example.com'] } });
    c.storage.sync.store.rules = {
      'docs.example.com': WORK_RULE,
      'code.example.com': WORK_RULE,
    };
    expect(await pinged(c)).toMatchObject({ routing: true, routes: ['code.example.com'] });
  });

  it('stops naming the shared hosts once they are on the never-ask list', async () => {
    const c = await boot({ settings: { enabled: true, neverAsk: ['example.com'] } });
    c.storage.sync.store.rules = { 'docs.example.com': WORK_RULE };
    peerRoutes(c, ['*.example.com']);
    const answer = await census(c);
    // Still a routing peer, and still worth saying so: linkward is holding every
    // request that is not excluded, so a host the peer adds tomorrow is a pair
    // again. What goes is the claim that these two both open docs.example.com,
    // because after this they do not.
    expect(answer.self.routing).toBe(true);
    expect(answer.clash).toHaveLength(1);
    expect(answer.clash[0].overlap).toEqual([]);
    expect(answer.line).not.toMatch(/docs\.example\.com/);
  });

  it('ignores a ping from an add-on that is not on the list', async () => {
    // `sender.id` is assigned by the browser, so it can be trusted. Anything else
    // is ignored in silence: other extensions are allowed to exist.
    const c = await boot();
    expect(await pinged(c, { id: 'something-else@example.com' })).toBeUndefined();
  });

  it('ignores a message it does not recognise from a peer that is on it', async () => {
    const c = await boot();
    let answer = 'untouched';
    c.runtime.onMessageExternal.emitSync({ type: 'cc:claim' }, { id: COMMANDER }, (r) => {
      answer = r;
    });
    await settle(30);
    expect(answer).toBe('untouched');
  });

  it('names the other add-on, and hands it the hosts it already routes', async () => {
    const c = await boot();
    c.storage.sync.store.rules = { 'docs.example.com': WORK_RULE };
    // A wildcard and a bare host never compare equal, and that pair IS the bug.
    peerRoutes(c, ['*.example.com']);
    const answer = await census(c);
    expect(answer.clash).toHaveLength(1);
    // And the sentence stops demanding a switch-off. The box used to open with
    // "Switch it off in one of them" and close, four lines later, with "it is
    // already done" — one warning contradicting itself.
    expect(answer.line).toMatch(/container commander 0\.5\.2.*gives way/s);
    expect(answer.line).not.toMatch(/Switch it off/);
    // What is left is still said: both still hold every request.
    expect(answer.line).toMatch(/can still open twice/);
    // The peer owns it now, so linkward neither claims it nor overlaps on it.
    // The host has not vanished from the page: it is reported as handed over.
    expect(answer.self.routes).toEqual([]);
    expect(answer.clash[0].overlap).toEqual([]);
    expect(answer.deferring).toEqual(['*.example.com']);
  });

  // Container commander wins on the hosts it manages. Not a button on two
  // settings pages: the add-on with a policy file behind it keeps the host, and
  // this one gives way, every time and without being asked.
  describe('standing down where the peer already routes', () => {
    /** Boot, let the peer publish, and get the cache filled the way a page does. */
    async function withPeer(c, routes, over = {}) {
      peerRoutes(c, routes, over);
      await census(c);
      return c;
    }

    it('releases the request instead of asking', async () => {
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      await c.tabs.onCreated.emit({ id: 7 });
      // {} is "carry on", and nothing was fetched in the wrong container on the
      // way to it — the request was never cancelled at all.
      expect(await ask(c, { url: 'https://docs.example.com/x' })).toEqual({});
    });

    it('covers every subdomain of what the peer published', async () => {
      // Same rule the rest of this extension matches hosts by. A peer that says
      // example.com has the whole tree, or the pair comes back one label down.
      const c = await boot();
      await withPeer(c, ['example.com']);
      await c.tabs.onCreated.emit({ id: 7 });
      expect(await ask(c, { url: 'https://deep.sub.example.com/x' })).toEqual({});
    });

    it('still asks about everything the peer did not publish', async () => {
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      await c.tabs.onCreated.emit({ id: 7 });
      expect(await ask(c, { url: 'https://other.example.org/x' })).toHaveProperty('redirectUrl');
    });

    it('does not stand down for a peer that is not routing', async () => {
      // Paused, dry run, or missing its host permission: it cancels nothing. A
      // stand-down here would leave the link to an add-on that has already
      // stood down itself, and it would open in no container at all — the same
      // bug seen from the other side, and just as quiet.
      const c = await boot();
      await withPeer(c, ['docs.example.com'], { routing: false });
      await c.tabs.onCreated.emit({ id: 7 });
      expect(await ask(c, { url: 'https://docs.example.com/x' })).toHaveProperty('redirectUrl');
    });

    it('goes back to asking once the peer stops answering', async () => {
      // Silence is read as "not routing" here because that is what it means
      // everywhere else in the census: the peer registers its listener
      // synchronously so a sleeping page can be woken for a ping, so no answer
      // means not installed. Two halves of one census reading one fact two ways
      // is the failure this whole mechanism exists to end.
      //
      // And it fails in the right direction. A returning pair is visible in one
      // click; links quietly opening in no container, because linkward is still
      // deferring to an add-on that was removed, is not.
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      c.runtime.sendMessage = vi.fn(async () => {
        throw new Error('gone');
      });
      await census(c);
      await c.tabs.onCreated.emit({ id: 7 });
      expect(await ask(c, { url: 'https://docs.example.com/x' })).toHaveProperty('redirectUrl');
    });

    /** A peer whose answer is held open until the test lets it go. */
    function slowPeer(c, routes) {
      const held = [];
      c.runtime.sendMessage = vi.fn((id, msg) => {
        if (id !== COMMANDER || msg?.type !== 'cc:ping') return Promise.resolve(undefined);
        return new Promise((resolve) => {
          held.push(() =>
            resolve({ id: COMMANDER, name: 'container commander', routing: true, routes }),
          );
        });
      });
      return {
        pings: () =>
          c.runtime.sendMessage.mock.calls.filter(
            ([id, m]) => id === COMMANDER && m?.type === 'cc:ping',
          ),
        release: async () => {
          for (const go of held.splice(0)) go();
          await settle(20);
        },
      };
    }

    it('asks once for a burst of links, not once per link', async () => {
      // standsDownFor starts the refresh from inside a decision, and does not
      // wait for it. Five links arriving together on a stale cache used to
      // start five rounds of two pings, all asking the same question of the
      // same two add-ons — and the slowest of them landed last and won.
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      vi.advanceTimersByTime(6 * 60 * 1000); // past the five-minute cache
      const peer = slowPeer(c, ['docs.example.com']);

      // Fired without awaiting, so every decision is taken while the first
      // refresh is still out. Awaiting each one in turn would let the cache go
      // fresh again between them and test nothing.
      const inFlight = [];
      for (const id of [1, 2, 3, 4, 5]) {
        await c.tabs.onCreated.emit({ id });
        inFlight.push(ask(c, { url: 'https://other.example.org/x', tabId: id }));
      }
      await settle(20);
      expect(peer.pings()).toHaveLength(1); // one round, one peer that answers
      await peer.release();
      await Promise.all(inFlight);
    });

    it('does not let a slow round overwrite an answer that landed after it', async () => {
      // A round started earlier can finish later: a ping waits up to two seconds
      // for a peer that may be asleep, while a settings page hands its replies
      // over at once. Without the sequence number the slow round wrote stale
      // content and stamped it with the current time — the worst of both.
      const c = await boot();
      // A rule of linkward's own on the host the slow round still believes in.
      // It is published only while that host is NOT being deferred, which makes
      // the winning list readable from the outside.
      c.storage.sync.store.rules = { 'old.example.com': WORK_RULE };
      await withPeer(c, ['old.example.com']);
      vi.advanceTimersByTime(6 * 60 * 1000);
      const peer = slowPeer(c, ['old.example.com']);

      await c.tabs.onCreated.emit({ id: 7 });
      const held = ask(c, { url: 'https://other.example.org/x' }); // starts the slow round
      await settle(20);

      // A census lands newer answers while that round is still out.
      peerRoutes(c, ['new.example.com']);
      await census(c);

      await peer.release(); // the slow round comes back with the old list
      await held;

      // Read through cc:ping, which answers from the cache and pings nobody.
      // Taking another census would re-ask and paper over whichever list won.
      // old.example.com is published again, so the newer list is the live one;
      // if the slow round had overwritten it, the host would still be deferred
      // and this would be empty.
      expect((await pinged(c)).routes).toEqual(['old.example.com']);
    });

    it('lets the stale list decide the request that noticed it was stale', async () => {
      // Raised in review as a bug and kept on purpose. An expired timestamp is
      // not evidence the peer left — only that nobody asked lately — and
      // refusing to match on it would ask about every link arriving while the
      // refresh is in flight, which is the pair again, on a burst, on a timer.
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      vi.advanceTimersByTime(6 * 60 * 1000);
      await c.tabs.onCreated.emit({ id: 7 });
      expect(await ask(c, { url: 'https://docs.example.com/x' })).toEqual({});
    });

    describe('on the link that starts the event page again', () => {
      // The browser unloads an idle event page, and a link handed over from
      // another application is usually what starts it again. Everything the
      // page kept in a variable is gone then, and the ping that refills the
      // list is a round trip to an add-on whose own page may be asleep.

      /** A peer that is asked while the page is being imported and answers when told to. */
      function sleepingPeer(routes) {
        const held = [];
        const sendMessage = vi.fn((id, msg) => {
          if (id !== COMMANDER || msg?.type !== 'cc:ping') return Promise.resolve(undefined);
          return new Promise((resolve) => {
            held.push(() =>
              resolve({ id: COMMANDER, name: 'container commander', routing: true, routes }),
            );
          });
        });
        const wake = async () => {
          for (const go of held.splice(0)) go();
          await settle(20);
        };
        return { sendMessage, wake };
      }

      /** storage.session as one run of the page left it, with the peer's answer in it. */
      async function unloadedAfter(routes) {
        const first = await boot();
        await withPeer(first, routes);
        return first.storage.session;
      }

      /**
       * The same area, with the read of the kept answer held until the test lets
       * it go. It answers with what was stored when it was ASKED, which is what
       * a real read does: a write that lands meanwhile is not in it.
       */
      function slowToRead(kept) {
        let release;
        const area = {
          ...kept,
          get: (k) => {
            if (k !== 'peerRoutes') return kept.get(k);
            const asked = k in kept.store ? { [k]: kept.store[k] } : {};
            return new Promise((resolve) => {
              release = () => resolve(asked);
            });
          },
        };
        return { area, release: () => release() };
      }

      it('gives way from what the peer said before the page was unloaded', async () => {
        // Without it the link is asked about here while container commander
        // reopens it: two tabs, on the first link after every idle period.
        const session = await unloadedAfter(['docs.example.com']);
        const peer = sleepingPeer(['docs.example.com']);
        const c = await boot({ session, sendMessage: peer.sendMessage });
        await c.tabs.onCreated.emit({ id: 7 });
        expect(await ask(c, { url: 'https://docs.example.com/x' })).toEqual({});
        // The answer was kept, not the question dropped: other hosts are asked about.
        await c.tabs.onCreated.emit({ id: 8 });
        expect(await ask(c, { url: 'https://other.example.org/x', tabId: 8 })).toHaveProperty(
          'redirectUrl',
        );
        await peer.wake();
      });

      it('reads the kept answer before it decides, when the request is the faster one', async () => {
        const kept = slowToRead(await unloadedAfter(['docs.example.com']));
        const peer = sleepingPeer(['docs.example.com']);
        const c = await boot({ session: kept.area, sendMessage: peer.sendMessage });
        await c.tabs.onCreated.emit({ id: 7 });
        const held = ask(c, { url: 'https://docs.example.com/x' });
        await settle(20);
        kept.release();
        expect(await held).toEqual({});
        await peer.wake();
      });

      it('believes an answer from this run over the one it kept', async () => {
        // The peer was removed while the page was unloaded. Nobody answers the
        // ping of this run, and that is newer than anything kept: standing down
        // for an add-on that is gone opens the link in no container at all.
        const kept = slowToRead(await unloadedAfter(['docs.example.com']));
        const c = await boot({ session: kept.area });
        await settle(20);
        // The read lands after the ping of this run has been answered.
        kept.release();
        await settle(20);
        await c.tabs.onCreated.emit({ id: 7 });
        expect(await ask(c, { url: 'https://docs.example.com/x' })).toHaveProperty('redirectUrl');
        // And the next start begins from the newer answer.
        expect(c.storage.session.store.peerRoutes.hosts).toEqual([]);
      });

      it('still stands down within one run when there is nowhere to keep the answer', async () => {
        const c = await boot({ session: false });
        await withPeer(c, ['docs.example.com']);
        await c.tabs.onCreated.emit({ id: 7 });
        expect(await ask(c, { url: 'https://docs.example.com/x' })).toEqual({});
      });
    });

    it('tells the peer it has been given way to, and which build is saying so', async () => {
      // The peer prints the version, and it has no other way to learn that its
      // own hosts are being released — without this it goes on warning about a
      // pair that no longer happens.
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      expect(await pinged(c)).toMatchObject({
        name: 'linkward',
        version: expect.any(String),
        defersTo: [COMMANDER],
      });
    });

    it('claims no hand-over when there is nothing to hand over', async () => {
      const c = await boot();
      await withPeer(c, ['docs.example.com'], { routing: false });
      expect((await pinged(c)).defersTo).toEqual([]);
    });

    it('never asks a peer from inside the reply to that peer', async () => {
      // myRoutingState answers cc:ping and reads the cache rather than pinging.
      // Two add-ons each waiting for the other's answer is a deadlock neither
      // can log its way out of.
      const c = await boot();
      await withPeer(c, ['docs.example.com']);
      c.runtime.sendMessage.mockClear();
      await pinged(c);
      expect(c.runtime.sendMessage).not.toHaveBeenCalled();
    });
  });

  it('asks every peer, and only for a ping', async () => {
    const c = await boot();
    peerRoutes(c, []);
    await census(c);
    expect(c.runtime.sendMessage.mock.calls.map(([id]) => id)).toEqual([
      'container-commander@sapn95.github.io',
      'beeline@sapn95.github.io',
    ]);
    for (const [, msg] of c.runtime.sendMessage.mock.calls) {
      expect(msg).toEqual({ type: 'cc:ping' });
    }
  });

  it('says nothing when the peer is installed but not routing', async () => {
    const c = await boot();
    c.storage.sync.store.rules = { 'docs.example.com': WORK_RULE };
    peerRoutes(c, ['*.example.com'], { routing: false });
    expect(await census(c)).toMatchObject({ clash: [], line: null });
  });

  it('says nothing when linkward itself is switched off', async () => {
    // Switching linkward off is one of the two correct answers to the problem, so
    // the warning has to disappear the moment it is taken.
    const c = await boot({ settings: { enabled: false } });
    peerRoutes(c, ['*.example.com']);
    expect(await census(c)).toMatchObject({ clash: [], line: null });
  });

  it('gives up on a peer that never answers rather than hanging the page', async () => {
    // An add-on that is installed but asleep, with no listener for this. The
    // settings page would otherwise wait for a reply that is not coming.
    const c = await boot();
    c.storage.sync.store.rules = { 'docs.example.com': WORK_RULE };
    c.runtime.sendMessage = vi.fn(() => new Promise(() => {}));
    let answer;
    c.runtime.onMessage.emitSync({ type: 'linkward:peers' }, {}, (r) => {
      answer = r;
    });
    await settle(30);
    expect(answer).toBeUndefined();
    vi.advanceTimersByTime(2000);
    await settle(30);
    expect(answer).toMatchObject({ clash: [], line: null });
  });

  it('treats a peer that is not installed as absent', async () => {
    // The ordinary case, and the one Firefox produces: sendMessage rejects with
    // "Could not establish connection. Receiving end does not exist." Absence is
    // not an error — neither of these add-ons is required for the other to work.
    const c = await boot();
    c.runtime.sendMessage = vi.fn(async () => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    });
    expect(await census(c)).toMatchObject({ clash: [], line: null });
  });

  it('treats a peer that throws on send as absent too', async () => {
    // Synchronously, rather than by rejecting. Both have been seen.
    const c = await boot();
    c.runtime.sendMessage = vi.fn(() => {
      throw new Error('Could not establish connection');
    });
    expect(await census(c)).toMatchObject({ clash: [], line: null });
  });

  it('says nothing at all when it cannot read its own settings', async () => {
    // Answering "not routing" from a failed read would be worse than answering
    // nothing: it is a peer's cue to stop warning about a clash that may well be
    // live. A reply with no `routing` in it is read as "no answer" on both sides.
    const c = await boot();
    c.storage.sync.get = vi.fn(async () => {
      throw new Error('Storage is unavailable');
    });
    // Named and versioned, but with no `routing` and no `defersTo`: the other
    // side reads a missing `routing` as "not routing", which under-warns rather
    // than inventing a clash. Claiming a hand-over here would be worse still —
    // it would quiet the peer's warning on the strength of a read that failed.
    const failed = await pinged(c);
    expect(failed).toEqual({ id: undefined, name: 'linkward', version: '9.9.9' });
    expect(failed.routing).toBeUndefined();
    expect(failed.defersTo).toBeUndefined();
    expect(await census(c)).toMatchObject({ clash: [], line: null });
  });

  it('does not ping anybody on Chrome', async () => {
    // This failure needs a request that can be cancelled before it is sent, which
    // is the ability Chrome MV3 removed. There, a second add-on is a fight over
    // one tab rather than a second tab — and the peers are Firefox add-ons.
    const c = await boot({ firefox: false });
    peerRoutes(c, ['*.example.com']);
    expect(await census(c)).toMatchObject({ clash: [], line: null });
    expect(c.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('leaves a message meant for somebody else alone', async () => {
    const c = await boot();
    let answer = 'untouched';
    c.runtime.onMessage.emitSync({ type: 'linkward:opened', tabId: 3 }, {}, (r) => {
      answer = r;
    });
    await settle();
    expect(answer).toBe('untouched');
  });
});

describe('when the settings page will not open', () => {
  it('does not leave an unhandled rejection behind', async () => {
    // An onClicked listener's promise is dropped by the dispatcher, so nothing
    // downstream can catch this. In an event page it is noise nobody sees and
    // a wake-up nobody asked for.
    const c = await boot();
    c.runtime.openOptionsPage = vi.fn(async () => {
      throw new Error('No tab could be created');
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    await c.action.onClicked.emit({ id: 1 });
    await settle(20);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

// A Firefox extension cannot start another application. The list below arrives
// from a helper the user installs separately, so there are three different
// "no" answers and the settings page has to tell them apart — an empty picker
// with no explanation reads as "this is broken".
describe('handing a link to another browser', () => {
  const CHROME = { id: 'com.example.chrome', name: 'Chrome', path: '/Applications/Chrome.app' };

  async function ask(c, message) {
    let answer;
    c.runtime.onMessage.emitSync(message, {}, (r) => {
      answer = r;
    });
    await settle(30);
    return answer;
  }

  /** A helper that answers, and the settings that let it be asked. */
  async function withHelper(over = {}, browsers = [CHROME]) {
    const c = await boot({ settings: { enabled: true, browsers: { enabled: true, ...over } } });
    c.permissions.contains = vi.fn(async () => true);
    c.runtime.sendNativeMessage = vi.fn(async (_host, msg) =>
      msg?.type === 'list' ? { ok: true, browsers } : { ok: true },
    );
    return c;
  }

  it('says nothing is on while the feature is switched off', async () => {
    const c = await boot({ settings: { enabled: true } });
    expect(await ask(c, { type: 'linkward:browsers' })).toMatchObject({
      enabled: false,
      browsers: [],
    });
    expect(c.runtime.sendNativeMessage).not.toHaveBeenCalled();
  });

  it('separates a refused permission from a missing helper', async () => {
    // Collapsing the two into an empty list would leave the settings page with
    // nothing to say about which one it is.
    const c = await boot({ settings: { enabled: true, browsers: { enabled: true } } });
    c.permissions.contains = vi.fn(async () => false);
    expect(await ask(c, { type: 'linkward:browsers' })).toMatchObject({
      granted: false,
      installed: false,
    });

    const d = await boot({ settings: { enabled: true, browsers: { enabled: true } } });
    d.permissions.contains = vi.fn(async () => true);
    expect(await ask(d, { type: 'linkward:browsers' })).toMatchObject({
      granted: true,
      installed: false,
    });
  });

  it('reports what the helper found', async () => {
    const c = await withHelper();
    const reply = await ask(c, { type: 'linkward:browsers' });
    expect(reply).toMatchObject({ enabled: true, granted: true, installed: true });
    expect(reply.browsers).toEqual([CHROME]);
  });

  it('shows only the chosen ones, and all of them when none is chosen', async () => {
    const other = { id: 'com.example.safari', name: 'Safari', path: '/Applications/Safari.app' };
    const all = [CHROME, other];
    expect((await ask(await withHelper({}, all), { type: 'linkward:browsers' })).browsers).toEqual(
      all,
    );
    const picked = await withHelper({ show: [other.id] }, all);
    expect((await ask(picked, { type: 'linkward:browsers' })).browsers).toEqual([other]);
  });

  it('opens by id, and sends the path the helper itself reported', async () => {
    // The picker page is web-accessible, so a path can be put into it through
    // the query string. It must never reach `open -a`, which is why the id is
    // what travels and the path is looked up here.
    const c = await withHelper();
    const reply = await ask(c, {
      type: 'linkward:open-in',
      id: CHROME.id,
      url: 'https://example.com/',
    });
    expect(reply).toMatchObject({ ok: true });
    expect(c.runtime.sendNativeMessage).toHaveBeenCalledWith(expect.any(String), {
      type: 'open',
      path: CHROME.path,
      url: 'https://example.com/',
    });
  });

  it('refuses a browser that is not on the list', async () => {
    const c = await withHelper({ show: ['com.example.safari'] });
    const reply = await ask(c, {
      type: 'linkward:open-in',
      id: CHROME.id,
      url: 'https://example.com/',
    });
    expect(reply).toMatchObject({ ok: false });
    expect(c.runtime.sendNativeMessage).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: 'open' }),
    );
  });

  it('asks for every shown icon in one call, not one call per browser', async () => {
    // `sendNativeMessage` starts a fresh helper process per message, and the
    // helper reads every application bundle on the machine to know which ones
    // are browsers. Measured at 1.27s for three icons asked separately.
    const other = { id: 'com.example.safari', name: 'Safari', path: '/Applications/Safari.app' };
    const c = await withHelper({}, [CHROME, other]);
    c.runtime.sendNativeMessage = vi.fn(async (_h, msg) =>
      msg?.type === 'list'
        ? { ok: true, browsers: [CHROME, other] }
        : { ok: true, icons: { [CHROME.path]: 'data:image/png;base64,AAA' } },
    );
    const reply = await ask(c, { type: 'linkward:icons', ids: [CHROME.id, other.id] });
    expect(reply.icons).toEqual({ [CHROME.id]: 'data:image/png;base64,AAA' });
    const icons = c.runtime.sendNativeMessage.mock.calls.filter(([, m]) => m?.type === 'icons');
    expect(icons).toHaveLength(1);
    expect(icons[0][1].paths).toEqual([CHROME.path, other.path]);
  });

  it('answers by id, so no path reaches the picker page', async () => {
    const c = await withHelper();
    c.runtime.sendNativeMessage = vi.fn(async (_h, msg) =>
      msg?.type === 'list'
        ? { ok: true, browsers: [CHROME] }
        : { ok: true, icons: { [CHROME.path]: 'data:image/png;base64,AAA' } },
    );
    const reply = await ask(c, { type: 'linkward:icons', ids: [CHROME.id] });
    expect(Object.keys(reply.icons)).toEqual([CHROME.id]);
  });

  it('passes on nothing that is not a data: image', async () => {
    // The helper is a local program the user installed, but this goes straight
    // into an `img.src` on a web-accessible page. A javascript: or http: URL
    // would be a request, or worse, made by the picker.
    const hostile = [
      'javascript:alert(1)',
      'https://tracker.example/pixel.gif',
      'data:text/html,x',
    ];
    for (const url of hostile) {
      const c = await withHelper();
      c.runtime.sendNativeMessage = vi.fn(async (_h, msg) =>
        msg?.type === 'list'
          ? { ok: true, browsers: [CHROME] }
          : { ok: true, icons: { [CHROME.path]: url } },
      );
      expect((await ask(c, { type: 'linkward:icons', ids: [CHROME.id] })).icons).toEqual({});
    }
  });

  it('refuses an icon for a browser the settings hide', async () => {
    const other = { id: 'com.example.safari', name: 'Safari', path: '/Applications/Safari.app' };
    const c = await withHelper({ show: [other.id] }, [CHROME, other]);
    const reply = await ask(c, { type: 'linkward:icons', ids: [CHROME.id] });
    expect(reply.icons).toEqual({});
    expect(c.runtime.sendNativeMessage).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: 'icons' }),
    );
  });

  it('answers an empty map when the helper dies mid-icon', async () => {
    const c = await withHelper();
    c.runtime.sendNativeMessage = vi.fn(async (_h, msg) => {
      if (msg?.type === 'list') return { ok: true, browsers: [CHROME] };
      throw new Error('gone');
    });
    expect(await ask(c, { type: 'linkward:icons', ids: [CHROME.id] })).toEqual({ icons: {} });
  });

  it('says so when the helper does not answer the open', async () => {
    const c = await withHelper();
    c.runtime.sendNativeMessage = vi.fn(async (_h, msg) => {
      if (msg?.type === 'list') return { ok: true, browsers: [CHROME] };
      throw new Error('gone');
    });
    const reply = await ask(c, {
      type: 'linkward:open-in',
      id: CHROME.id,
      url: 'https://example.com/',
    });
    expect(reply.ok).toBe(false);
    expect(reply.why).toMatch(/did not answer/);
  });
});
