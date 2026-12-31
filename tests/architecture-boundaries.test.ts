import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const CONTRACTS_DIR = path.join(SRC, 'contracts');
const COMPONENTS_DIR = path.join(SRC, 'components');
const FEATURES_DIR = path.join(SRC, 'features');
const API_DIR = path.join(SRC, 'app', 'api');
const SHELL_FILE = path.join(COMPONENTS_DIR, 'public-page-shell.tsx');
const HEADER_FILE = path.join(COMPONENTS_DIR, 'public-header.tsx');
const FOOTER_FILE = path.join(COMPONENTS_DIR, 'public-footer.tsx');

interface ImportRef {
  specifier: string;
  typeOnly: boolean;
}

function relative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function listFiles(dir: string, predicate: (file: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function parseFile(file: string): ts.SourceFile {
  const source = readFileSync(file, 'utf8');
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function isImportTypeOnly(clause: ts.ImportClause | undefined): boolean {
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly);
}

function isExportTypeOnly(statement: ts.ExportDeclaration): boolean {
  if (statement.isTypeOnly) return true;
  if (!statement.exportClause) return false;
  if (ts.isNamespaceExport(statement.exportClause)) return false;
  return statement.exportClause.elements.length > 0
    && statement.exportClause.elements.every((element) => element.isTypeOnly);
}

function collectImports(sourceFile: ts.SourceFile): ImportRef[] {
  const refs: ImportRef[] = [];
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      refs.push({
        specifier: statement.moduleSpecifier.text,
        typeOnly: isImportTypeOnly(statement.importClause),
      });
    } else if (
      ts.isExportDeclaration(statement)
      && statement.moduleSpecifier
      && ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      refs.push({
        specifier: statement.moduleSpecifier.text,
        typeOnly: isExportTypeOnly(statement),
      });
    }
  }
  return refs;
}

function isFile(candidate: string): boolean {
  return existsSync(candidate) && statSync(candidate).isFile();
}

function resolveLocal(specifier: string, fromFile: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier);
  else return null;

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  return candidates.find(isFile) ?? null;
}

const FORBIDDEN_DB_TARGETS = new Set([
  path.join(SRC, 'lib', 'db.ts'),
  path.join(SRC, 'lib', 'database-runtime.ts'),
]);

function importsDatabaseRuntime(specifier: string, fromFile: string): boolean {
  if (specifier === '@prisma/client' || specifier.startsWith('@prisma/client/')) return true;
  const resolved = resolveLocal(specifier, fromFile);
  return resolved !== null && FORBIDDEN_DB_TARGETS.has(resolved);
}

function jsxTargetBindings(sourceFile: ts.SourceFile, filePath: string, targetFile: string): Set<string> {
  const bindings = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!statement.importClause || statement.importClause.isTypeOnly) continue;
    if (resolveLocal(statement.moduleSpecifier.text, filePath) !== targetFile) continue;
    if (statement.importClause.name) bindings.add(statement.importClause.name.text);
    const named = statement.importClause.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) bindings.add(element.name.text);
    }
  }
  return bindings;
}

function rendersTarget(sourceFile: ts.SourceFile, filePath: string, targetFile: string): boolean {
  const bindings = jsxTargetBindings(sourceFile, filePath, targetFile);
  if (bindings.size === 0) return false;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      && ts.isIdentifier(node.tagName)
      && bindings.has(node.tagName.text)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function reachesTarget(entry: string, targetFile: string): boolean {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const sourceFile = parseFile(file);
    if (rendersTarget(sourceFile, file, targetFile)) return true;
    for (const ref of collectImports(sourceFile)) {
      const resolved = resolveLocal(ref.specifier, file);
      if (resolved && resolved.startsWith(SRC + path.sep)) queue.push(resolved);
    }
  }
  return false;
}

describe('repository architecture boundaries', () => {
  it('共享契约只依赖纯契约与 zod，不引入服务端/浏览器运行时', () => {
    const files = listFiles(CONTRACTS_DIR, (file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sourceFile = parseFile(file);
      for (const ref of collectImports(sourceFile)) {
        if (ref.typeOnly) continue;
        const resolved = resolveLocal(ref.specifier, file);
        if (resolved) {
          expect(
            resolved.startsWith(CONTRACTS_DIR + path.sep),
            `${relative(file)} 运行时导入了契约目录外的本地模块: ${ref.specifier}`,
          ).toBe(true);
        } else {
          expect(ref.specifier, `${relative(file)} 运行时导入了非契约依赖`).toBe('zod');
        }
      }
    }
  });

  it('浏览器 API 客户端不导入服务端数据库或运行时模块', () => {
    const files = listFiles(FEATURES_DIR, (file) => /\.(ts|tsx)$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    const forbiddenExternal = new Set(['fs', 'path', 'node:crypto', 'next/server', 'server-only', '@prisma/client']);
    for (const file of files) {
      const sourceFile = parseFile(file);
      for (const ref of collectImports(sourceFile)) {
        if (ref.typeOnly) continue;
        expect(forbiddenExternal.has(ref.specifier), `${relative(file)} 导入了 ${ref.specifier}`).toBe(false);
        const resolved = resolveLocal(ref.specifier, file);
        if (!resolved) continue;
        const target = path.relative(SRC, resolved).split(path.sep).join('/');
        const allowed = target.startsWith('features/')
          || target.startsWith('contracts/')
          || target.startsWith('lib/shared/')
          || target.endsWith('.client.ts');
        expect(allowed, `${relative(file)} 运行时导入了非浏览器客户端模块: ${ref.specifier}`).toBe(true);
      }
    }
  });

  it('Route Handler 与组件不直接访问数据库；仅 health 探针例外', () => {
    const routeFiles = listFiles(API_DIR, (file) => file.endsWith(`${path.sep}route.ts`));
    expect(routeFiles.length).toBeGreaterThan(0);
    const healthRoute = path.join(API_DIR, 'health', 'route.ts');
    for (const file of routeFiles) {
      if (file === healthRoute) continue;
      const sourceFile = parseFile(file);
      for (const ref of collectImports(sourceFile)) {
        expect(
          importsDatabaseRuntime(ref.specifier, file),
          `${relative(file)} 直接导入了数据库模块: ${ref.specifier}`,
        ).toBe(false);
      }
    }

    const componentFiles = listFiles(COMPONENTS_DIR, (file) => /\.(ts|tsx)$/.test(file));
    expect(componentFiles.length).toBeGreaterThan(0);
    for (const file of componentFiles) {
      const sourceFile = parseFile(file);
      for (const ref of collectImports(sourceFile)) {
        expect(
          importsDatabaseRuntime(ref.specifier, file),
          `${relative(file)} 直接导入了数据库模块: ${ref.specifier}`,
        ).toBe(false);
      }
    }
  });

  it('公开页面统一通过 PublicPageShell 渲染公共头部与页脚', () => {
    const entries = [
      path.join(SRC, 'app', 'page.tsx'),
      path.join(SRC, 'app', 'news', '[id]', 'page.tsx'),
      path.join(SRC, 'app', 'news', 'page.tsx'),
      path.join(SRC, 'app', 'news', 'page', '[page]', 'page.tsx'),
      path.join(SRC, 'app', 'news', 'category', '[category]', 'page.tsx'),
      path.join(SRC, 'app', 'news', 'category', '[category]', 'page', '[page]', 'page.tsx'),
      path.join(SRC, 'app', 'tools', 'page.tsx'),
      path.join(SRC, 'app', 'about', 'page.tsx'),
    ];
    for (const entry of entries) {
      expect(reachesTarget(entry, SHELL_FILE), `${relative(entry)} 未渲染 PublicPageShell`).toBe(true);
    }
    const shell = parseFile(SHELL_FILE);
    expect(rendersTarget(shell, SHELL_FILE, HEADER_FILE), 'PublicPageShell 未渲染公共头部').toBe(true);
    expect(rendersTarget(shell, SHELL_FILE, FOOTER_FILE), 'PublicPageShell 未渲染公共页脚').toBe(true);
  });
});
