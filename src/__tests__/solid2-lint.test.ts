import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = process.cwd();
const oxlintBin = path.join(
  repoRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);

function lintSnippet(code: string, ext = ".tsx"): { status: number; output: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "solid2-lint-"));
  const filePath = path.join(tmpDir, `sample${ext}`);
  try {
    fs.writeFileSync(filePath, code, "utf8");
    const res =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/c", oxlintBin, "-c", path.join(repoRoot, ".oxlintrc.json"), filePath], {
            cwd: repoRoot,
            encoding: "utf8",
          })
        : spawnSync(oxlintBin, ["-c", path.join(repoRoot, ".oxlintrc.json"), filePath], {
            cwd: repoRoot,
            encoding: "utf8",
          });
    return {
      status: res.status ?? 1,
      output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("solid2 lint allows valid Solid 2.0 idioms", () => {
  const res = lintSnippet(`
    import { createContext, createEffect, createMemo, createSignal, createStore, For, Loading, onSettled, Show } from "solid-js";
    import { dynamic, render } from "@solidjs/web";

    const ThemeCtx = createContext<"light" | "dark">("light");

    export function Demo(props: { items: string[]; active: boolean }) {
      const [count, setCount] = createSignal(0);
      const [state, setState] = createStore({ n: 0 });
      const doubled = createMemo(() => count() * 2);
      const Tag = dynamic(() => (props.active ? "section" : "div"));

      createEffect(
        () => doubled(),
        (val) => {
          document.title = String(val);
        },
      );

      onSettled(() => {
        setState((draft) => {
          draft.n += 1;
        });
        return () => {};
      });

      return (
        <ThemeCtx value="light">
          <Loading fallback={<p>loading</p>}>
            <Tag class={["card", { active: props.active }]} tabindex={0}>
              <Show when={props.active}>
                <button type="button" onClick={() => setCount((c) => c + 1)}>
                  {state.n}
                </button>
              </Show>
              <For each={props.items} keyed={false}>
                {(item, idx) => <span data-idx={idx}>{item()}</span>}
              </For>
            </Tag>
          </Loading>
        </ThemeCtx>
      );
    }

    export function mountDemo(el: HTMLElement) {
      return render(() => <Demo items={[]} active={true} />, el);
    }
  `);
  assert.equal(res.status, 0, `Expected valid Solid 2.0 snippet to pass:\n${res.output}`);
});

test("solid2 lint bans Solid 1.9 subpaths, removed APIs, legacy JSX, 1-arg effects, path store setters, and prop destructuring", () => {
  const cases: Array<{ name: string; code: string; expected: RegExp }> = [
    {
      name: "solid-js/web subpath",
      code: `import { render } from "solid-js/web"; export { render };`,
      expected: /@solidjs\/web/,
    },
    {
      name: "solid-js/store subpath",
      code: `import { createStore } from "solid-js/store"; export { createStore };`,
      expected: /solid-js\/store/,
    },
    {
      name: "vite-plugin-solid",
      code: `import solid from "vite-plugin-solid"; export default solid;`,
      expected: /@solidjs\/vite-plugin/,
    },
    {
      name: "removed 1.9 APIs (onMount, createResource, mergeProps, batch, produce)",
      code: `import { onMount, createResource, mergeProps, batch, produce } from "solid-js"; export { onMount, createResource, mergeProps, batch, produce };`,
      expected: /onSettled[\s\S]*createResource[\s\S]*merge\(\)[\s\S]*batch\(\)[\s\S]*produce\(\)/,
    },
    {
      name: "1.9 JSX elements and Provider",
      code: `
        export function Bad(props: { items: string[]; Ctx: any }) {
          return (
            <props.Ctx.Provider value={1}>
              <Suspense fallback={null}>
                <ErrorBoundary fallback={null}>
                  <Index each={props.items}>{(x: any) => <span>{x()}</span>}</Index>
                  <Dynamic component="div" />
                </ErrorBoundary>
              </Suspense>
            </props.Ctx.Provider>
          );
        }
      `,
      expected: /Context\.Provider[\s\S]*Loading[\s\S]*Errored[\s\S]*keyed=\{false\}[\s\S]*dynamic\(\(\) =>/,
    },
    {
      name: "1.9 JSX classList, use:, on:, bool:, attr:, camelCase HTML attrs",
      code: `
        export function BadAttrs() {
          return <div classList={{ a: true }} use:tip={1} on:click={() => {}} bool:hidden={true} attr:x="1" tabIndex={0} />;
        }
      `,
      expected: /classList[\s\S]*use:\*[\s\S]*on:\*[\s\S]*bool:\*[\s\S]*attr:\*[\s\S]*tabindex/,
    },
    {
      name: "1-arg createEffect",
      code: `import { createEffect } from "solid-js"; createEffect(() => { console.log(1); });`,
      expected: /requires 2 arguments/,
    },
    {
      name: "1.x path store setter",
      code: `import { createStore } from "solid-js"; const [s, setS] = createStore({ a: 1 }); setS("a", 2); export { s };`,
      expected: /draft callback form/,
    },
    {
      name: "props destructuring in Solid component",
      code: `export function BadComp({ title }: { title: string }) { return <div>{title}</div>; }`,
      expected: /Do not destructure props/,
    },
  ];

  for (const tc of cases) {
    const res = lintSnippet(tc.code);
    assert.notEqual(res.status, 0, `Expected failure for case "${tc.name}"`);
    assert.match(res.output, tc.expected, `Unexpected diagnostic for case "${tc.name}":\n${res.output}`);
  }
});
