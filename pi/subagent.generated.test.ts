/** Exercise the patched upstream extension without starting Pi or an LLM.
 * SUBAGENT_SOURCE_PATH points to the packaged subagent extension directory. */
import { build } from "bun";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const extension = process.env.SUBAGENT_SOURCE_PATH;
const require = createRequire(import.meta.url);

if (extension) {
  // Bundle the real module graph, not a reimplementation of agent discovery
  // or dispatch. Only Pi's SDK and the child process are replaced below.
  const built = await build({
    entrypoints: [join(extension, "index.ts")],
    target: "node",
    format: "cjs",
    external: ["@earendil-works/*", "typebox"],
  });
  assert.ok(built.success, built.logs.map(String).join("\n"));
  const source = await built.outputs[0].text();

  function fixture(
    options: {
      context?: "present" | "missing" | "invalid";
      tools?: string | string[];
      exitCode?: number;
      output?: string;
      nativeUsage?: boolean;
      missingUsage?: boolean;
      ledger?: string;
      abortOnSpawn?: AbortController;
    } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
    const config = join(root, "config");
    mkdirSync(join(config, "agents"), { recursive: true });
    const contextFile = join(root, "context.json");
    const context = '[{"id":1}]\n';
    const frontmatter: Record<string, unknown> = {
      name: "worker",
      description: "Test worker",
      tools: options.tools,
    };
    if (options.context === "invalid") frontmatter.contextFile = 42;
    else if (options.context) frontmatter.contextFile = contextFile;
    if (options.context === "present") writeFileSync(contextFile, context);
    // A JSON mapping is also valid YAML frontmatter. Parsing belongs to Pi;
    // the stub preserves its contract so we can test metadata propagation.
    writeFileSync(
      join(config, "agents", "worker.md"),
      `---\n${JSON.stringify(frontmatter)}\n---\nWorker instructions.`,
    );

    const spawns: Array<{ command: string; args: string[]; scope?: string; cwd: string }> = [];
    const projects = ["first project", "second project"].map((name) => {
      const cwd = join(root, name);
      const dir = join(cwd, ".pi", "agents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "local.md"), `---\n{"name":"local","description":"fixture"}\n---\n${name}`);
      return cwd;
    });
    const kills: string[] = [];
    const spawn = (command: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) => {
      spawns.push({ command, args: [...args], cwd: opts.cwd, scope: opts.env?.PI_SUBAGENT_NAME });
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        signalCode: null,
        kill: (signal: string) => {
          kills.push(signal);
          queueMicrotask(() => proc.emit("close", null, signal));
          return true;
        },
      });
      if (options.abortOnSpawn) {
        queueMicrotask(() => options.abortOnSpawn!.abort());
        return proc;
      }
      queueMicrotask(() => {
        if (options.nativeUsage) proc.stdout.emit("data", JSON.stringify({ type: "entry_appended", entry: { type: "usage", provider: "fixture", model: "grandchild", usage: { cost: { total: 3 } } } }) + "\n");
        proc.stdout.emit(
          "data",
          JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "fixture",
              model: "child",
              stopReason: options.missingUsage ? "error" : "stop",
              usage: options.missingUsage ? undefined : { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 2 } },
              content: [{ type: "text", text: options.output ?? "done" }],
            },
          }) + "\n",
        );
        if (options.exitCode) proc.stderr.emit("data", "fixture child diagnostic\n");
        proc.emit("close", options.exitCode ?? 0);
      });
      return proc;
    };
    const sdk = {
      DEFAULT_MAX_LINES: 10,
      DEFAULT_MAX_BYTES: 4096,
      truncateHead: (text: string, limits?: { maxLines: number }) => {
        const lines = text.split("\n");
        const maxLines = limits?.maxLines ?? 10;
        return { content: lines.slice(0, maxLines).join("\n"), totalLines: lines.length, outputLines: Math.min(lines.length, maxLines), truncated: lines.length > maxLines };
      },
      CONFIG_DIR_NAME: ".pi",
      getAgentDir: () => join(root, "user"),
      parseFrontmatter: (text: string) => {
        const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
        assert.ok(match);
        return { frontmatter: JSON.parse(match[1]), body: match[2] };
      },
      withFileMutationQueue: (_path: string, run: () => Promise<unknown>) =>
        run(),
      StringEnum: () => ({}),
      Type: Object.fromEntries(
        ["Object", "String", "Optional", "Array", "Boolean"].map((name) => [
          name,
          () => ({}),
        ]),
      ),
    };
    const module = { exports: {} as { default: (pi: any) => void } };
    runInNewContext(
      source,
      {
        module,
        exports: module.exports,
        require: (name: string) => {
          if (name === "node:child_process") return { spawn };
          if (name.startsWith("@earendil-works/") || name === "typebox")
            return sdk;
          return require(name);
        },
        process: {
          env: { PI_CONFIG_DIR: config, PI_NATIVE_SUBAGENT_USAGE: options.nativeUsage ? "1" : undefined, PI_COST_LEDGER: options.ledger, PI_HARNESS_WRAPPER: join(root, "wrapper path", "pi") },
          argv: ["pi"],
          execPath: "/test/pi",
        },
        Buffer,
        setTimeout,
        clearTimeout,
      },
      { filename: join(extension!, "index.ts") },
    );
    let tool: any;
    const usageRecords: any[] = [];
    module.exports.default({
      appendUsage: (record: any) => usageRecords.push(record),
      on: () => {},
      registerTool: (registered: any) => {
        tool = registered;
      },
    });
    assert.equal(tool?.name, "subagent");
    return {
      spawns,
      usageRecords,
      kills,
      projects,
      wrapper: join(root, "wrapper path", "pi"),
      runProjects: (mode: "chain" | "tasks", confirm: (title: string, body: string) => Promise<boolean>) =>
        tool.execute("projects", { agentScope: "project", [mode]: projects.map((cwd, i) => ({ agent: "local", cwd, task: i ? "follow {previous}" : "start" })) }, undefined, undefined, {
          cwd: root, hasUI: true, isProjectTrusted: () => true, ui: { confirm },
        }),
      contextFile,
      context,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
      run: (task: string, onUpdate?: (update: any) => void) =>
        tool.execute(
          "call-1",
          { agent: "worker", task },
          options.abortOnSpawn?.signal,
          onUpdate,
          {
            cwd: root,
            hasUI: false,
          },
        ),
    };
  }

  test("packaged subagent reads contextFile metadata and injects it into the child task", async (t) => {
    const f = fixture({ context: "present", tools: "none" });
    t.after(f.cleanup);
    const result = await f.run("review this");
    assert.notEqual(result.isError, true);
    assert.equal(f.spawns.length, 1);
    const args = f.spawns[0].args;
    assert.equal(
      args.at(-1),
      `Task: review this\n\nInjected context from ${f.contextFile}:\n${f.context}`,
    );
    assert.ok(args.includes("--no-tools"));
    assert.ok(!args.includes("--tools"));
  });

  test("packaged subagent fails before spawning when its context file is missing", async (t) => {
    const f = fixture({ context: "missing" });
    t.after(f.cleanup);
    const result = await f.run("review this");
    assert.equal(result.details.isError, true);
    assert.match(result.content[0].text, /Could not read context file/);
    assert.equal(f.spawns.length, 0);
  });

  test("packaged subagent leaves ordinary tasks and explicit tools unchanged", async (t) => {
    const f = fixture({ tools: ["read", "bash"] });
    t.after(f.cleanup);
    const result = await f.run("ordinary task");
    assert.notEqual(result.isError, true);
    assert.equal(f.spawns.length, 1);
    const args = f.spawns[0].args;
    assert.equal(args.at(-1), "Task: ordinary task");
    assert.equal(args[args.indexOf("--tools") + 1], "read,bash");
    assert.ok(!args.includes("--no-tools"));
  });

  test("reports running progress, completion, and delegated scope", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const statuses: string[] = [];
    const result = await f.run("ordinary task", (update) => statuses.push(update.details.results[0].status));
    assert.ok(statuses.includes("running"));
    assert.equal(result.details.results[0].status, "completed");
    assert.equal(f.spawns[0].scope, "worker");
    assert.equal(f.spawns[0].command, f.wrapper);
  });

  test("preserves child stderr and exit status without a progress callback", async (t) => {
    const f = fixture({ exitCode: 7 });
    t.after(f.cleanup);
    const result = await f.run("ordinary task");
    assert.equal(result.details.results[0].status, "failed");
    assert.equal(result.details.results[0].exitCode, 7);
    assert.match(result.details.results[0].stderr, /fixture child diagnostic/);
  });

  test("native usage records child and forwarded usage once, even on failure", async (t) => {
    const f = fixture({ nativeUsage: true, exitCode: 7 });
    t.after(f.cleanup);
    await f.run("fixture task");
    assert.deepEqual(f.usageRecords.map((r) => [r.kind, r.model, r.usage.cost.total]), [["subagent", "grandchild", 3], ["subagent", "child", 2]]);
    const legacy = fixture({ nativeUsage: true, ledger: "/test/ledger" });
    t.after(legacy.cleanup);
    await legacy.run("fixture task");
    assert.deepEqual(legacy.usageRecords, []);
  });

  test("parallel native accounting keeps both child streams separate", async (t) => {
    const f = fixture({ nativeUsage: true });
    t.after(f.cleanup);
    await f.runProjects("tasks", async () => true);
    assert.equal(f.usageRecords.length, 4);
    assert.equal(f.usageRecords.reduce((total, r) => total + r.usage.cost.total, 0), 10);
  });

  test("missing assistant usage does not hide child errors or invent a charge", async (t) => {
    const f = fixture({ nativeUsage: true, missingUsage: true });
    t.after(f.cleanup);
    const result = await f.run("fixture task");
    assert.equal(result.details.results[0].status, "failed");
    assert.deepEqual(f.usageRecords.map((r) => r.model), ["grandchild"]);
  });

  test("abort terminates the child and waits for close", async (t) => {
    const f = fixture({ abortOnSpawn: new AbortController() });
    t.after(f.cleanup);
    const result = await f.run("cancel this");
    assert.deepEqual(f.kills, ["SIGTERM"]);
    assert.equal(result.details.results[0].status, "aborted");
  });

  for (const mode of ["tasks", "chain"] as const) {
    test(`${mode} resolves per-task cwd and requires approval for other project agents`, async (t) => {
      const f = fixture();
      t.after(f.cleanup);
      let prompts = 0;
      const confirm = (approve: boolean) => async (_title: string, body: string) => {
        prompts++;
        for (const cwd of f.projects) assert.ok(body.includes(join(cwd, ".pi", "agents", "local.md")));
        assert.equal(f.spawns.length, 0);
        return approve;
      };
      await f.runProjects(mode, confirm(false));
      assert.equal(f.spawns.length, 0);
      const result = await f.runProjects(mode, confirm(true));
      assert.equal(prompts, 2);
      assert.deepEqual(f.spawns.map((spawn) => spawn.cwd).sort(), [...f.projects].sort());
      assert.ok(result.details.results.every((entry: any) => entry.status === "completed"));
      if (mode === "chain") assert.ok(f.spawns[1].args.includes("Task: follow done"));
    });
  }

  test("truncates displayed output without losing the full result details", async (t) => {
    const output = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const f = fixture({ output });
    t.after(f.cleanup);
    const result = await f.run("long output");
    assert.ok(!result.content[0].text.includes("line 19"));
    assert.equal(result.details.results[0].messages[0].content[0].text, output);
  });

  test("packaged subagent ignores non-string contextFile metadata", async (t) => {
    const f = fixture({ context: "invalid" });
    t.after(f.cleanup);
    const result = await f.run("ordinary task");
    assert.notEqual(result.isError, true);
    assert.equal(f.spawns.length, 1);
    assert.equal(f.spawns[0].args.at(-1), "Task: ordinary task");
  });
}
