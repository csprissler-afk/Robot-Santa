// Local Node-only runner for the same Worker modules. Not included in production bundles.
import ts from "typescript";
import { readFile } from "node:fs/promises";
export async function resolve(specifier, context, next) {
  if (
    specifier.startsWith(".") &&
    context.parentURL &&
    /\.(ts|mjs)$/.test(context.parentURL) &&
    !specifier.match(/\.[a-z]+$/i)
  ) {
    return next(new URL(specifier + ".ts", context.parentURL).href, context);
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url.endsWith(".ts"))
    return {
      format: "module",
      shortCircuit: true,
      source: ts.transpileModule(await readFile(new URL(url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    };
  if (url.endsWith(".json") && !url.includes("node_modules"))
    return {
      format: "module",
      shortCircuit: true,
      source: `export default ${await readFile(new URL(url), "utf8")}`,
    };
  return next(url, context);
}
