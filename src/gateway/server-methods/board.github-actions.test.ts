import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import type { BoardSnapshot } from "../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { commandResult } from "../../agents/github-identity.test-support.js";
import { clearGitHubCredentialVerificationCache } from "../../agents/github-oauth-client.js";
import { resolveManagedGitHubProfileDir } from "../../agents/github-tool-identity.js";
import { createTestBoardStore } from "../../boards/board-store.test-support.js";
import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import * as processExec from "../../process/exec.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { toRequestUrl } from "../../test-utils/provider-usage-fetch.js";
import { drainSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { GITHUB_SUPPORT_UNAVAILABLE_MESSAGE } from "../github-public-api.js";
import { createBoardHarness } from "./board.test-support.js";

const profileId = "ghp_11111111111111111111111111111111";
const token = "synthetic-board-token";
const run = {
  id: 1,
  name: "CI",
  display_title: "Fix",
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  html_url: "https://github.com/owner/repo/actions/runs/1",
  run_started_at: "2026-09-01T00:00:00Z",
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:00Z",
  event: "push",
  workflow_id: 2,
  run_attempt: 1,
};
const result = { total_count: 1, workflow_runs: [run] };
const json = (value: unknown) => new Response(JSON.stringify(value));
const accountResponse = () => json({ id: 100, login: "fixture-user", avatar_url: null });
type BoardResponse = ReturnType<ReturnType<typeof createBoardHarness>["invoke"]>;
async function expectDenied(pending: BoardResponse, message?: string | RegExp, code?: string) {
  const response = await pending;
  expect(response.mock.calls[0]?.[0]).toBe(false);
  if (message !== undefined) {
    expect(response.mock.calls[0]?.[2]?.message).toMatch(message);
  }
  if (code !== undefined) {
    expect(response.mock.calls[0]).toEqual([
      false,
      undefined,
      expect.objectContaining({ code, message }),
    ]);
  }
  expect(JSON.stringify(response.mock.calls)).not.toContain(token);
}
async function expectWaiting(started: Promise<unknown>, pending: Promise<unknown>) {
  expect(await Promise.race([started.then(() => "waiting"), pending.then(() => "done")])).toBe(
    "waiting",
  );
}
describe("board authenticated GitHub Actions", () => {
  let state: OpenClawTestState;
  let boardStore: ReturnType<typeof createTestBoardStore>;
  let caseNumber = 0;
  let config: OpenClawConfig;
  let actions: () => Response | Promise<Response>;
  let http: Mock<typeof fetch>;
  const account = vi.fn(async () => accountResponse());
  const native = vi.fn<typeof processExec.runCommandBuffered>();
  const workScopes: AsyncWorkScope[] = [];

  const boardSessionKey = (agentId = "main") => `agent:${agentId}:runs-${caseNumber}`;
  const boardTarget = () => ({ sessionKey: boardSessionKey(), agentId: "main" });
  const widgetInput = () => ({
    sessionKey: boardSessionKey(),
    name: "runs",
    content: { kind: "html", html: "runs" },
    declared: { tools: ["github.actions.runs:Owner/Repo"] },
  });

  beforeAll(async () => {
    state = await createOpenClawTestState({
      prefix: "board-github-",
      env: { GH_TOKEN: undefined, GITHUB_TOKEN: undefined },
    });
    boardStore = createTestBoardStore({ stateDir: state.stateDir });
  });

  afterAll(() => state?.cleanup());

  const credentialDir = () =>
    resolveManagedGitHubProfileDir({ agentId: "main", scope: "system", profileId });
  async function writeCredential(credential: string) {
    const profile = credentialDir();
    await fs.mkdir(profile, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(profile, "hosts.yml"),
      `github.com:\n  oauth_token: ${credential}\n`,
      { mode: 0o600 },
    );
  }

  beforeEach(async () => {
    caseNumber += 1;
    resetPluginRuntimeStateForTest();
    clearGitHubCredentialVerificationCache();
    state.envVars.GH_TOKEN = undefined;
    state.envVars.GITHUB_TOKEN = undefined;
    state.envVars.GH_HOST = undefined;
    state.envVars.GH_ENTERPRISE_TOKEN = undefined;
    state.envVars.GITHUB_ENTERPRISE_TOKEN = undefined;
    state.applyEnv();
    config = {
      agents: { entries: { main: {} } },
      tools: { exec: { mode: "full" }, github: { profileId } },
      gateway: { controlUi: { github: { token: "synthetic-preview-only" } } },
    };
    await writeCredential(token);
    native.mockReset().mockRejectedValue(new Error("Unexpected native credential subprocess"));
    vi.spyOn(processExec, "runCommandBuffered").mockImplementation(native);
    actions = () => json(result);
    account.mockReset().mockImplementation(async () => accountResponse());
    http = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url) =>
        toRequestUrl(url).endsWith("/user") ? account() : actions(),
      );
    vi.stubGlobal("fetch", http);
  });

  function createGitHubBoardHarness() {
    const work = new AsyncWorkScope();
    workScopes.push(work);
    return createBoardHarness(undefined, {}, boardStore, {
      getRuntimeConfig: () => config,
      trackExecution: (execute) => work.track(execute),
    });
  }
  afterEach(async () => {
    await Promise.all(workScopes.splice(0).map((work) => work.drain()));
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetPluginRuntimeStateForTest();
    await drainSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
    await fs.rm(credentialDir(), { recursive: true, force: true });
  });

  async function reader(
    harness = createGitHubBoardHarness(),
    name = "runs",
    agentId = "main",
    repository = "Owner/Repo",
  ) {
    const sessionKey = boardSessionKey(agentId);
    const saved = await harness.invoke("board.widget.put", {
      ...widgetInput(),
      sessionKey,
      name,
      declared: { tools: [`github.actions.runs:${repository}`] },
    });
    expect(saved.mock.calls[0]?.[0], JSON.stringify(saved.mock.calls[0]?.[2])).toBe(true);
    const board = await harness.invoke("board.get", { sessionKey });
    const snapshot = board.mock.calls[0]![1] as BoardSnapshot;
    const widget = snapshot.widgets.find((candidate) => candidate.name === name)!;
    return {
      ...harness,
      read: (params: Record<string, unknown> = { repository: "owner/repo" }) =>
        harness.invoke("board.data.read", {
          ticket: widget.viewTicket,
          bindingId: "github.actions.runs",
          params,
        }),
    };
  }
  const actionCalls = () => http.mock.calls.filter(([url]) => !toRequestUrl(url).endsWith("/user"));
  function useNativeCredentials() {
    delete config.tools!.github;
    native.mockImplementation(async () => commandResult(token));
  }
  function holdNativeCredentials() {
    clearGitHubCredentialVerificationCache();
    const started = createDeferred();
    const release = createDeferred();
    native.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return commandResult(token);
    });
    return { started, release };
  }
  const removeWidget = (
    harness: Pick<ReturnType<typeof createBoardHarness>, "invoke">,
    name = "runs",
  ) =>
    harness.invoke("board.update", {
      sessionKey: boardSessionKey(),
      ops: [{ kind: "widget_remove", name }],
    });

  // The fork ships no GitHub library: a granted read says so and never reaches GitHub.
  it.each(["managed", "native CLI"])(
    "answers that GitHub support is not part of this build (%s credentials)",
    async (source) => {
      if (source === "native CLI") {
        useNativeCredentials();
      }
      const { read } = await reader();
      await expectDenied(read(), GITHUB_SUPPORT_UNAVAILABLE_MESSAGE);
      expect(actionCalls()).toHaveLength(0);
    },
  );

  it("rejects another repository's grant before preparing credentials", async () => {
    const { read } = await reader(undefined, undefined, undefined, "owner/other");
    const callsBeforeRead = http.mock.calls.length;
    await expectDenied(read(), "not granted");
    expect(http).toHaveBeenCalledTimes(callsBeforeRead);
  });

  it("rejects malformed or authority-overriding params without changing a usable board", async () => {
    const { read, store } = await reader();
    const target = boardTarget();
    const before = await store.getSnapshot(target);
    const callsBeforeRead = http.mock.calls.length;
    for (const invalid of [
      { repository: "../repo" },
      { repository: "owner/repo/extra" },
      { repository: "owner/.." },
      { perPage: 0 },
      { perPage: 31 },
      { perPage: 1.5 },
      { workflow: "../ci.yml" },
      { branch: "main\n" },
      { branch: `bad${String.fromCharCode(0)}branch` },
      { branch: `bad${String.fromCharCode(0x7f)}branch` },
      { created: "2026-02-30" },
      { status: "unknown" },
      { excludePullRequests: "true" },
      ...["agentId", "profile", "token", "headers", "url", "method", "maxBytes"].map((field) => ({
        [field]: "forbidden",
      })),
    ]) {
      const response = await read({ repository: "owner/repo", ...invalid });
      expect(response.mock.calls[0], JSON.stringify(invalid)).toEqual([
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: expect.stringContaining("Invalid GitHub Actions parameters"),
        }),
      ]);
      expect(http).toHaveBeenCalledTimes(callsBeforeRead);
    }
    expect(await store.getSnapshot(target)).toEqual(before);
    await expectDenied(read(), GITHUB_SUPPORT_UNAVAILABLE_MESSAGE);
    expect(actionCalls()).toHaveLength(0);
  });

  it("does not start an Actions read after its widget is removed during credential preparation", async () => {
    useNativeCredentials();
    const { read, invoke } = await reader();
    const { started, release } = holdNativeCredentials();
    const pending = read();
    try {
      await expectWaiting(started.promise, pending);
      await removeWidget({ invoke });
    } finally {
      release.resolve();
    }
    await expectDenied(pending);
    expect(actionCalls()).toHaveLength(0);
  });

});
