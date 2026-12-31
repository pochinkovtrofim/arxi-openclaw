import { beforeEach, describe, expect, it, vi } from "vitest";

const pageState = vi.hoisted(() => ({ page: null as Record<string, unknown> | null }));
const sessionMocks = vi.hoisted(() => ({
  assertPageNavigationCompletedSafely: vi.fn(async () => {}),
  ensurePageState: vi.fn(() => ({})),
  getPageForTargetId: vi.fn(async () => {
    if (!pageState.page) {
      throw new Error("missing page");
    }
    return pageState.page;
  }),
  storeRoleRefsForTarget: vi.fn(),
}));

const pageCdpMocks = vi.hoisted(() => ({
  markBackendDomRefsOnPage: vi.fn(async () => new Set<string>()),
  withCdpSnapshotRoot: vi.fn(
    async ({ run }: { run: (backendNodeId: number) => Promise<unknown> }) => await run(1),
  ),
  withPageScopedCdpClient: vi.fn(
    async ({ fn }: { fn: (send: () => Promise<unknown>) => unknown }) =>
      await fn(async () => ({
        nodes: [{ nodeId: "root", backendDOMNodeId: 1, role: { value: "generic" } }],
      })),
  ),
}));

vi.mock("./pw-session.js", () => sessionMocks);
vi.mock("./pw-session.page-cdp.js", () => pageCdpMocks);
const snapshots = await import("./pw-tools-core.snapshot.js");

const strictNavigationOptions = {
  cdpUrl: "http://127.0.0.1:18792",
  cdpPolicy: {},
  targetId: "tab-1",
  ssrfPolicy: { allowPrivateNetwork: false },
};

function createSnapshotPage(overrides: Record<string, unknown>) {
  const mainFrame = {};
  return {
    mainFrame: vi.fn(() => mainFrame),
    frames: vi.fn(() => [mainFrame]),
    on: vi.fn(),
    off: vi.fn(),
    ...overrides,
  };
}

describe("browser snapshot navigation policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pageState.page = null;
  });

  it("preserves proxy routing when rechecking an AI snapshot's current URL", async () => {
    const ariaSnapshot = vi.fn(async () => 'button "Tickets"');
    const evaluateAll = vi.fn(async () => []);
    pageState.page = createSnapshotPage({
      url: vi.fn(() => "https://example.com/tickets"),
      locator: () => ({ evaluateAll }),
      ariaSnapshot,
    });
    const options = {
      cdpUrl: "http://127.0.0.1:18792",
      cdpPolicy: {},
      targetId: "tab-1",
      refsMode: "aria",
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
      browserProxyMode: "explicit-browser-proxy",
    } as const;

    await snapshots.snapshotRoleViaPlaywright(options);

    expect(sessionMocks.assertPageNavigationCompletedSafely).toHaveBeenCalledWith({
      cdpUrl: options.cdpUrl,
      targetId: options.targetId,
      page: pageState.page,
      response: null,
      ssrfPolicy: options.ssrfPolicy,
      browserProxyMode: options.browserProxyMode,
    });
    expect(sessionMocks.assertPageNavigationCompletedSafely).toHaveBeenCalledBefore(ariaSnapshot);
    expect(ariaSnapshot).toHaveBeenCalledBefore(evaluateAll);
  });

  it.each([
    {
      name: "role snapshots",
      run: snapshots.snapshotRoleViaPlaywright,
      prepare: () => {
        const elementHandle = vi.fn(async () => ({ dispose: vi.fn(async () => {}) }));
        return {
          page: createSnapshotPage({ locator: vi.fn(() => ({ elementHandle })) }),
          capture: pageCdpMocks.withPageScopedCdpClient,
        };
      },
    },
    {
      name: "aria snapshots",
      run: snapshots.snapshotAriaViaPlaywright,
      prepare: () => ({
        page: createSnapshotPage({}),
        capture: pageCdpMocks.withPageScopedCdpClient,
      }),
    },
  ])("re-checks current page URL before $name", async ({ run, prepare }) => {
    const { page, capture } = prepare();
    pageState.page = { ...page, url: vi.fn(() => "https://example.com") };

    await run(strictNavigationOptions);

    expect(sessionMocks.assertPageNavigationCompletedSafely).toHaveBeenCalledWith({
      cdpUrl: strictNavigationOptions.cdpUrl,
      targetId: strictNavigationOptions.targetId,
      ssrfPolicy: strictNavigationOptions.ssrfPolicy,
      page: pageState.page,
      response: null,
    });
    expect(sessionMocks.assertPageNavigationCompletedSafely).toHaveBeenCalledBefore(capture);
  });
});
