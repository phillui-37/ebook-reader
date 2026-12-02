// Oxlint JS plugin enforcing Solid 2.0-only imports, APIs, JSX, effects, and stores.
// Derived directly from solid-js@2.0.4 CHEATSHEET.md ("What changed from 1.x").

const BANNED_IMPORT_SOURCES = new Map([
  ["solid-js/web", 'Use "@solidjs/web" instead of removed Solid 1.x subpath "solid-js/web".'],
  ["solid-js/store", 'Import store APIs directly from "solid-js" instead of removed Solid 1.x subpath "solid-js/store".'],
  ["solid-js/h", 'Use "@solidjs/h" instead of removed Solid 1.x subpath "solid-js/h".'],
  ["solid-js/html", 'Use "@solidjs/html" instead of removed Solid 1.x subpath "solid-js/html".'],
  ["solid-js/universal", 'Use "@solidjs/universal" instead of removed Solid 1.x subpath "solid-js/universal".'],
  ["solid-js/jsx-runtime", 'Use "@solidjs/web" jsxImportSource instead of removed "solid-js/jsx-runtime".'],
  ["solid-js/jsx-dev-runtime", 'Use "@solidjs/web" jsxImportSource instead of removed "solid-js/jsx-dev-runtime".'],
  ["vite-plugin-solid", 'Use "@solidjs/vite-plugin" instead of legacy Solid 1.x "vite-plugin-solid".'],
]);

const BANNED_SOLID_SPECIFIERS = new Map([
  ["Suspense", "Use <Loading> instead of Solid 1.x <Suspense>."],
  ["SuspenseList", "Use <Reveal> instead of Solid 1.x <SuspenseList>."],
  ["ErrorBoundary", "Use <Errored> instead of Solid 1.x <ErrorBoundary>."],
  ["Index", "Use <For keyed={false}> instead of removed Solid 1.x <Index>."],
  ["Dynamic", "Use dynamic(() => ...) factory from @solidjs/web instead of deprecated <Dynamic>."],
  ["mergeProps", "Use merge() instead of Solid 1.x mergeProps()."],
  ["splitProps", "Use omit() instead of Solid 1.x splitProps()."],
  ["unwrap", "Use snapshot() instead of Solid 1.x unwrap()."],
  ["onMount", "Use onSettled(() => { ...; return () => cleanup(); }) instead of Solid 1.x onMount()."],
  ["createSelector", "Use createProjection() or createStore(fn) instead of Solid 1.x createSelector()."],
  ["equalFn", "Use isEqual() instead of Solid 1.x equalFn."],
  ["getListener", "Use getObserver() instead of Solid 1.x getListener()."],
  ["batch", "Microtask batching is default in Solid 2.0; remove batch() or use flush() when needed."],
  ["createComputed", "Use createMemo(), split createEffect(), or function-form createSignal() instead of createComputed()."],
  ["createResource", "Use async createMemo() with <Loading> instead of removed Solid 1.x createResource()."],
  ["startTransition", "Transitions are built in for Solid 2.0; remove startTransition()."],
  ["useTransition", "Use isPending() and built-in transitions instead of removed Solid 1.x useTransition()."],
  ["on", "Use two-argument createEffect(compute, apply) instead of removed Solid 1.x on() helper."],
  ["onError", "Use <Errored> or createEffect(compute, { effect, error }) instead of removed onError()."],
  ["catchError", "Use <Errored> or createEffect(compute, { effect, error }) instead of removed catchError()."],
  ["produce", "Solid 2.0 store setters are draft-first by default; remove produce()."],
  ["createMutable", "Use createStore() with draft setters instead of removed Solid 1.x createMutable()."],
  ["modifyMutable", "Use createStore() with draft setters instead of removed Solid 1.x modifyMutable()."],
  ["observable", "Use from() or createEffect() instead of removed Solid 1.x observable()."],
  ["indexArray", "Use mapArray() instead of removed Solid 1.x indexArray()."],
  ["resetErrorBoundaries", "Solid 2.0 <Errored> boundaries heal automatically; remove resetErrorBoundaries()."],
]);

const BANNED_JSX_ELEMENTS = new Map([
  ["Suspense", "Use <Loading> instead of Solid 1.x <Suspense>."],
  ["SuspenseList", "Use <Reveal> instead of Solid 1.x <SuspenseList>."],
  ["ErrorBoundary", "Use <Errored> instead of Solid 1.x <ErrorBoundary>."],
  ["Index", "Use <For keyed={false}> instead of Solid 1.x <Index>."],
  ["Dynamic", "Use dynamic(() => ...) factory instead of deprecated <Dynamic>."],
]);

const BANNED_JSX_NAMESPACES = new Map([
  ["use", "Solid 1.x use:* directives are removed in 2.0; use ref={directive(...)} instead."],
  ["attr", "Solid 1.x attr:* namespace is removed in 2.0; use standard attributes instead."],
  ["bool", "Solid 1.x bool:* namespace is removed in 2.0; boolean attributes work natively."],
  ["prop", "Solid 1.x prop:* namespace is removed in 2.0; use standard attributes or ref instead."],
  ["on", "Solid 1.x on:* namespace is removed in 2.0; use camelCase onClick or ref listener."],
  ["oncapture", "Solid 1.x oncapture:* namespace is removed in 2.0; attach a capture listener via ref."],
]);

const BANNED_JSX_ATTRIBUTES = new Map([
  ["classList", "Solid 1.x classList is removed in 2.0; use class={{ ... }} or class={[...]}."],
  ["className", "Use HTML class instead of React className."],
  ["htmlFor", "Use HTML for instead of React htmlFor."],
]);

const BANNED_CAMELCASE_HTML_ATTRS = new Map([
  ["tabIndex", "tabindex"],
  ["readOnly", "readonly"],
  ["autoFocus", "autofocus"],
  ["colSpan", "colspan"],
  ["rowSpan", "rowspan"],
  ["maxLength", "maxlength"],
  ["minLength", "minlength"],
]);

const BANNED_LEGACY_CALLS = new Set([
  "onMount",
  "createResource",
  "createComputed",
  "batch",
  "produce",
  "mergeProps",
  "splitProps",
  "unwrap",
  "createSelector",
  "createMutable",
  "modifyMutable",
  "useTransition",
  "startTransition",
  "catchError",
  "onError",
  "resetErrorBoundaries",
]);

function getImportSpecifierName(spec) {
  if (!spec || spec.type !== "ImportSpecifier") return null;
  if (spec.imported.type === "Identifier") return spec.imported.name;
  if (spec.imported.type === "Literal") return String(spec.imported.value);
  return null;
}

function isPascalCase(name) {
  return typeof name === "string" && /^[A-Z][A-Za-z0-9]*$/.test(name);
}

function isIntrinsicElement(openingEl) {
  return (
    openingEl?.name?.type === "JSXIdentifier" &&
    /^[a-z]/.test(openingEl.name.name)
  );
}

const plugin = {
  meta: {
    name: "solid2",
  },
  rules: {
    "no-v1-imports": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow Solid 1.x subpath imports and removed/renamed APIs.",
        },
        schema: [],
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            const source = node.source?.value;
            if (typeof source !== "string") return;

            const bannedSourceMsg = BANNED_IMPORT_SOURCES.get(source);
            if (bannedSourceMsg) {
              context.report({ node: node.source, message: bannedSourceMsg });
              return;
            }

            if (source === "solid-js" || source === "@solidjs/web") {
              for (const spec of node.specifiers) {
                const name = getImportSpecifierName(spec);
                if (!name) continue;
                const msg = BANNED_SOLID_SPECIFIERS.get(name);
                if (msg) {
                  context.report({ node: spec, message: msg });
                }
              }
            }
          },
        };
      },
    },

    "no-v1-jsx": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow Solid 1.x JSX elements, directives, namespaces, Provider syntax, and classList.",
        },
        schema: [],
      },
      create(context) {
        return {
          JSXOpeningElement(node) {
            if (node.name.type === "JSXIdentifier") {
              const bannedElMsg = BANNED_JSX_ELEMENTS.get(node.name.name);
              if (bannedElMsg) {
                context.report({ node: node.name, message: bannedElMsg });
              }
            } else if (
              node.name.type === "JSXMemberExpression" &&
              node.name.property.type === "JSXIdentifier" &&
              node.name.property.name === "Provider"
            ) {
              context.report({
                node: node.name,
                message: "Solid 1.x <Context.Provider> is removed in 2.0; render <Context value={...}> directly.",
              });
            }

            const intrinsic = isIntrinsicElement(node);
            for (const attr of node.attributes) {
              if (attr.type !== "JSXAttribute") continue;

              if (attr.name.type === "JSXNamespacedName") {
                const ns = attr.name.namespace.name;
                const nsMsg = BANNED_JSX_NAMESPACES.get(ns);
                if (nsMsg) {
                  context.report({ node: attr.name, message: nsMsg });
                }
              } else if (attr.name.type === "JSXIdentifier") {
                const attrName = attr.name.name;
                const attrMsg = BANNED_JSX_ATTRIBUTES.get(attrName);
                if (attrMsg) {
                  context.report({ node: attr.name, message: attrMsg });
                } else if (intrinsic && BANNED_CAMELCASE_HTML_ATTRS.has(attrName)) {
                  const lower = BANNED_CAMELCASE_HTML_ATTRS.get(attrName);
                  context.report({
                    node: attr.name,
                    message: `Solid 2.0 uses lowercase HTML attributes: use "${lower}" instead of "${attrName}".`,
                  });
                }
              }
            }
          },
        };
      },
    },

    "no-v1-effect": {
      meta: {
        type: "problem",
        docs: {
          description: "Require Solid 2.0 two-argument createEffect/createRenderEffect and ban removed 1.x calls.",
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            if (node.callee.type !== "Identifier") return;
            const name = node.callee.name;

            if (name === "createEffect" || name === "createRenderEffect") {
              if (node.arguments.length < 2) {
                context.report({
                  node,
                  message: `Solid 2.0 ${name}(compute, apply) requires 2 arguments (compute phase + apply phase or { effect, error } bundle). Single-arg 1.x form is banned.`,
                });
              }
              return;
            }

            if (BANNED_LEGACY_CALLS.has(name)) {
              const msg = BANNED_SOLID_SPECIFIERS.get(name) || `Removed Solid 1.x call "${name}()" is banned in Solid 2.0.`;
              context.report({ node, message: msg });
            }
          },
        };
      },
    },

    "no-v1-store-setter": {
      meta: {
        type: "problem",
        docs: {
          description: "Enforce Solid 2.0 draft-first store setters instead of Solid 1.x path setters.",
        },
        schema: [],
      },
      create(context) {
        const storeSetters = new Set();

        return {
          VariableDeclarator(node) {
            if (
              node.id.type === "ArrayPattern" &&
              node.id.elements.length >= 2 &&
              node.id.elements[1]?.type === "Identifier" &&
              node.init?.type === "CallExpression" &&
              node.init.callee.type === "Identifier" &&
              (node.init.callee.name === "createStore" || node.init.callee.name === "createOptimisticStore")
            ) {
              storeSetters.add(node.id.elements[1].name);
            }
          },
          CallExpression(node) {
            if (node.callee.type !== "Identifier" || !storeSetters.has(node.callee.name)) {
              return;
            }
            const args = node.arguments;
            const first = args[0];
            const isCallback =
              args.length === 1 &&
              first &&
              (first.type === "ArrowFunctionExpression" || first.type === "FunctionExpression");

            if (!isCallback) {
              context.report({
                node,
                message: `Solid 1.x path/object store setter syntax is banned; use Solid 2.0 draft callback form: ${node.callee.name}((draft) => { ... }).`,
              });
            }
          },
        };
      },
    },

    "no-props-destructure": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow destructuring component props in Solid 2.0 TSX components.",
        },
        schema: [],
      },
      create(context) {
        const filename = context.filename || "";
        if (!filename.endsWith(".tsx") && !filename.endsWith(".jsx")) {
          return {};
        }

        function checkComponentParams(name, params, reportNode) {
          if (!isPascalCase(name)) return;
          const first = params?.[0];
          if (first && first.type === "ObjectPattern") {
            context.report({
              node: first || reportNode,
              message: `Do not destructure props in Solid component "${name}"; accept (props) and read props.x to preserve reactivity.`,
            });
          }
        }

        return {
          FunctionDeclaration(node) {
            if (node.id?.type === "Identifier") {
              checkComponentParams(node.id.name, node.params, node.id);
            }
          },
          VariableDeclarator(node) {
            if (
              node.id.type === "Identifier" &&
              node.init &&
              (node.init.type === "ArrowFunctionExpression" || node.init.type === "FunctionExpression")
            ) {
              checkComponentParams(node.id.name, node.init.params, node.id);
            }
          },
        };
      },
    },
  },
};

export default plugin;
