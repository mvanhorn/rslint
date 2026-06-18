import { Rslint, lint } from '@rslint/core';
import { describe, test, expect } from '@rstest/core';
import path from 'node:path';
import os from 'node:os';
import { writeFile, rm, mkdtemp } from 'node:fs/promises';

const fixturesDir = path.resolve(import.meta.dirname, '../fixtures');

// A self-contained config (overrideConfigFile:true → no discovery, only
// overrideConfig). array-type is non-type-aware so it runs even on a gap file.
const arrayTypeConfig = [
  {
    files: ['**/*.ts'],
    languageOptions: { parserOptions: { project: ['./tsconfig.json'] } },
    rules: { '@typescript-eslint/array-type': 'error' },
    plugins: ['@typescript-eslint'],
  },
];

describe('Rslint class', () => {
  test('lintText returns ESLint-shaped LintResult[]', async () => {
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: arrayTypeConfig,
    });
    try {
      const results = await rslint.lintText('let a: Array<string> = [];', {
        filePath: 'gap-rslint.ts',
      });
      expect(results).toHaveLength(1);
      const r = results[0];
      // filePath is absolute (ESLint contract; outputFixes guards on it).
      expect(path.isAbsolute(r.filePath)).toBe(true);
      expect(r.filePath.endsWith('gap-rslint.ts')).toBe(true);
      expect(r.errorCount).toBe(1);
      expect(r.warningCount).toBe(0);
      expect(r.messages).toHaveLength(1);
      const m = r.messages[0];
      expect(m.ruleId).toBe('@typescript-eslint/array-type');
      expect(m.severity).toBe(2); // error → 2
      expect(m.line).toBe(1);
      expect(m.column).toBe(8);
      expect(m.endLine).toBe(1);
      expect(m.endColumn).toBe(21);
      expect(m.messageId).toBe('errorStringArray');
      // fix is a flat UTF-16 range + replacement text (Array<string> → string[]).
      expect(m.fix.range).toEqual([7, 20]);
      expect(m.fix.text).toBe('string[]');
    } finally {
      await rslint.close();
    }
  });

  test('warn level maps to severity 1', async () => {
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: [
        {
          files: ['**/*.ts'],
          languageOptions: { parserOptions: { project: ['./tsconfig.json'] } },
          rules: { '@typescript-eslint/array-type': 'warn' },
          plugins: ['@typescript-eslint'],
        },
      ],
    });
    try {
      const results = await rslint.lintText('let a: Array<string> = [];', {
        filePath: 'gap-rslint-warn.ts',
      });
      const r = results[0];
      expect(r.errorCount).toBe(0);
      expect(r.warningCount).toBe(1);
      expect(r.messages[0].severity).toBe(1); // warn → 1
    } finally {
      await rslint.close();
    }
  });

  test('fix:true returns per-result output + fixable count', async () => {
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: arrayTypeConfig,
      fix: true,
    });
    try {
      const results = await rslint.lintText('let a: Array<string> = [];', {
        filePath: 'gap-rslint-fix.ts',
      });
      const r = results[0];
      expect(r.output).toBe('let a: string[] = [];');
      expect(r.fixableErrorCount).toBe(1);
      // Single-pass (design §8): messages still report the pre-fix diagnostics
      // — the fixable error is in `output` AND still listed, unlike ESLint's
      // post-fix re-lint. Pinned so this reverse-of-ESLint behavior is explicit.
      expect(r.messages).toHaveLength(1);
      expect(r.errorCount).toBe(1);
    } finally {
      await rslint.close();
    }
  });

  test('a clean file yields a result with zero messages', async () => {
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: arrayTypeConfig,
    });
    try {
      const results = await rslint.lintText('let a: string[] = [];', {
        filePath: 'gap-rslint-clean.ts',
      });
      expect(results).toHaveLength(1);
      expect(results[0].messages).toHaveLength(0);
      expect(results[0].errorCount).toBe(0);
    } finally {
      await rslint.close();
    }
  });

  test('lintFiles globs files and returns one result per file', async () => {
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: arrayTypeConfig,
    });
    try {
      const results = await rslint.lintFiles('src/index.ts');
      expect(results).toHaveLength(1);
      expect(path.isAbsolute(results[0].filePath)).toBe(true);
      expect(results[0].filePath.endsWith(path.join('src', 'index.ts'))).toBe(
        true,
      );
    } finally {
      await rslint.close();
    }
  });

  test('outputFixes writes output to absolute paths, skips no-output/relative', async () => {
    const { readFile, rm, mkdtemp } = await import('node:fs/promises');
    const os = await import('node:os');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'rslint-outputfixes-'));
    const target = path.join(tmp, 'a.ts');
    const noOutput = path.join(tmp, 'b.ts');
    const base = {
      messages: [],
      errorCount: 0,
      warningCount: 0,
      fixableErrorCount: 0,
      fixableWarningCount: 0,
    };
    try {
      await Rslint.outputFixes([
        { ...base, filePath: target, output: 'let a: string[] = [];' },
        { ...base, filePath: noOutput }, // no output → skipped
        { ...base, filePath: '__rslint_relskip_probe__.ts', output: 'x' }, // relative → skipped
      ]);
      expect(await readFile(target, 'utf8')).toBe('let a: string[] = [];');
      let bWritten = true;
      try {
        await readFile(noOutput);
      } catch {
        bWritten = false;
      }
      expect(bWritten).toBe(false);
      // Relative path is skipped (isAbsolute guard): nothing written to cwd.
      let relWritten = true;
      try {
        await readFile(
          path.resolve(process.cwd(), '__rslint_relskip_probe__.ts'),
        );
      } catch {
        relWritten = false;
      }
      expect(relWritten).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('lintText converts a rule suggestion to ESLint shape', async () => {
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: [
        {
          files: ['**/*.ts'],
          languageOptions: { parserOptions: { project: ['./tsconfig.json'] } },
          rules: { eqeqeq: 'error' },
        },
      ],
    });
    try {
      const results = await rslint.lintText(
        'const a = 1;\nconst b = 2;\nconst c = a == b;',
        { filePath: 'gap-eqeqeq.ts' },
      );
      const m = results[0].messages.find((x) => x.ruleId === 'eqeqeq');
      expect(m).toBeDefined();
      expect(m.suggestions).toHaveLength(1);
      const s = m.suggestions[0];
      expect(s.messageId).toBe('replaceOperator');
      expect(s.desc).toBe("Use '===' instead of '=='.");
      expect(s.fix.range).toHaveLength(2);
      expect(s.fix.text).toBe('===');
    } finally {
      await rslint.close();
    }
  });

  test('lintText without filePath uses the <text> sentinel, outputFixes skips it', async () => {
    const { readdir } = await import('node:fs/promises');
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: arrayTypeConfig,
      fix: true,
    });
    try {
      const results = await rslint.lintText('let a: Array<string> = [];'); // no filePath
      expect(results[0].filePath).toBe('<text>');
      expect(path.isAbsolute(results[0].filePath)).toBe(false);
      const before = (await readdir(fixturesDir)).length;
      await Rslint.outputFixes(results); // must skip the non-absolute <text>
      const after = await readdir(fixturesDir);
      expect(after.length).toBe(before); // no phantom __text__.ts written
      expect(after.includes('__text__.ts')).toBe(false);
    } finally {
      await rslint.close();
    }
  });

  test('auto-discovers config and appends overrideConfig', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'rslint-discover-'));
    try {
      await writeFile(
        path.join(tmp, 'rslint.config.mjs'),
        "export default [{ files: ['**/*.ts'], rules: { eqeqeq: 'error' } }];\n",
      );
      // No overrideConfigFile → auto-discover; overrideConfig appends no-var.
      const rslint = new Rslint({
        cwd: tmp,
        overrideConfig: [{ files: ['**/*.ts'], rules: { 'no-var': 'error' } }],
      });
      try {
        const results = await rslint.lintText('var c = 1 == 2;', {
          filePath: 'a.ts',
        });
        const ruleIds = new Set(results[0].messages.map((m) => m.ruleId));
        expect(ruleIds.has('eqeqeq')).toBe(true); // from discovered config
        expect(ruleIds.has('no-var')).toBe(true); // from appended overrideConfig
      } finally {
        await rslint.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('lintFiles returns one result per matched file, routed correctly', async () => {
    const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'rslint-multifile-'));
    try {
      await writeFile(
        path.join(tmp, 'rslint.config.mjs'),
        "export default [{ files: ['**/*.ts'], rules: { 'no-var': 'error' } }];\n",
      );
      await mkdir(path.join(tmp, 'sub'), { recursive: true });
      await writeFile(path.join(tmp, 'dirty.ts'), 'var x = 1;\n'); // 1 no-var
      await writeFile(path.join(tmp, 'sub', 'clean.ts'), 'const y = 1;\n'); // 0
      const rslint = new Rslint({ cwd: tmp });
      try {
        const results = await rslint.lintFiles('**/*.ts');
        const byBase = new Map(
          results.map((r) => [path.basename(r.filePath), r]),
        );
        expect(byBase.size).toBe(2);
        expect(byBase.get('dirty.ts').messages).toHaveLength(1);
        expect(byBase.get('dirty.ts').messages[0].ruleId).toBe('no-var');
        // clean file still produces a (zero-message) result.
        expect(byBase.get('clean.ts').messages).toHaveLength(0);
      } finally {
        await rslint.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('multi-edit fix: merged message.fix applied equals Go output', async () => {
    // no-extra-bind emits TWO fix edits (drop `.bind` + the `(this)` arg);
    // mergeFixes collapses them into one span. Applying that JS-merged fix to
    // the source must equal Go's in-band output — exercises both the multi-edit
    // merge branch and JS↔Go fix agreement.
    const code = 'const f = (function () { return 1; }).bind(this);';
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: [
        {
          files: ['**/*.ts'],
          languageOptions: { parserOptions: { project: ['./tsconfig.json'] } },
          rules: { 'no-extra-bind': 'error' },
        },
      ],
      fix: true,
    });
    try {
      const results = await rslint.lintText(code, { filePath: 'gap-bind.ts' });
      const r = results[0];
      const m = r.messages.find((x) => x.ruleId === 'no-extra-bind');
      expect(m).toBeDefined();
      expect(m.fix).toBeDefined();
      expect(m.fix.range).toHaveLength(2);
      const applied =
        code.slice(0, m.fix.range[0]) + m.fix.text + code.slice(m.fix.range[1]);
      expect(applied).toBe(r.output);
    } finally {
      await rslint.close();
    }
  });

  test('cross-layer oracle: low-level lint() and Rslint.lintText agree field-by-field', async () => {
    const code = 'let a: Array<string> = [];';
    const cfg = [
      {
        files: ['**/*.ts'],
        languageOptions: { parserOptions: { project: ['./tsconfig.json'] } },
        rules: { '@typescript-eslint/array-type': 'error' },
        plugins: ['@typescript-eslint'],
      },
    ];
    const filePath = path.join(fixturesDir, 'gap-oracle.ts');
    // Low-level lint() → wire (Go) shape.
    const wire = await lint({
      config: cfg,
      configDirectory: fixturesDir,
      workingDirectory: fixturesDir,
      files: [filePath],
      fileContents: { [filePath]: code },
    });
    const d = wire.diagnostics.find(
      (x) => x.ruleName === '@typescript-eslint/array-type',
    );
    // High-level Rslint.lintText → ESLint (JS) shape.
    const rslint = new Rslint({
      cwd: fixturesDir,
      overrideConfigFile: true,
      overrideConfig: cfg,
    });
    try {
      const results = await rslint.lintText(code, {
        filePath: 'gap-oracle.ts',
      });
      const m = results[0].messages.find(
        (x) => x.ruleId === '@typescript-eslint/array-type',
      );
      expect(d).toBeDefined();
      expect(m).toBeDefined();
      // Assert the reshape MAPPING (not two hardcoded equal constants):
      expect(m.severity).toBe(d.severity === 'error' ? 2 : 1);
      expect(m.ruleId).toBe(d.ruleName);
      expect(m.column).toBe(d.range.start.column);
      expect(m.endColumn).toBe(d.range.end.column);
      expect(m.fix.range[0]).toBe(d.fixes[0].startPos);
      expect(m.fix.range[1]).toBe(d.fixes[0].endPos);
      expect(m.fix.text).toBe(d.fixes[0].text);
    } finally {
      await rslint.close();
    }
  });

  test('lintFiles keeps fix.range BOM-stripped and re-prepends the BOM only to output', async () => {
    // A disk file whose bytes start with a UTF-8 BOM: Go reads it BOM-stripped,
    // so its fix offsets and Output carry no BOM. fix.range stays BOM-stripped
    // (matching ESLint v10, whose fix.range is relative to BOM-stripped source,
    // and the message column); only `output` gets the BOM re-prepended so
    // outputFixes writes back the real on-disk file. (lintText is unaffected —
    // its overlay keeps the BOM and Go's offsets already include it.)
    const BOM = String.fromCharCode(0xfeff);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'rslint-bom-'));
    try {
      await writeFile(path.join(tmp, 'tsconfig.json'), '{}');
      await writeFile(
        path.join(tmp, 'bom.ts'),
        BOM + 'let a: Array<string> = [];\n',
      );
      const rslint = new Rslint({
        cwd: tmp,
        overrideConfigFile: true,
        overrideConfig: arrayTypeConfig,
        fix: true,
      });
      try {
        const results = await rslint.lintFiles('bom.ts');
        expect(results).toHaveLength(1);
        const m = results[0].messages[0];
        // Identical to the no-BOM lintText case (line 47): BOM-stripped [7, 20].
        expect(m.fix.range).toEqual([7, 20]);
        expect(m.fix.text).toBe('string[]');
        // Only output carries the BOM.
        expect(results[0].output).toBe(BOM + 'let a: string[] = [];\n');
      } finally {
        await rslint.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('lintFiles multi-edit fix on a BOM-prefixed file: merged range BOM-stripped, output keeps BOM', async () => {
    // no-extra-bind emits a multi-edit fix; on a BOM-prefixed disk file the
    // merged range must stay BOM-stripped (Go's coordinate space) so applying it
    // to the BOM-stripped body reproduces output minus its BOM. Exercises the
    // multi-edit merge branch together with the strip-then-re-prepend path.
    const BOM = String.fromCharCode(0xfeff);
    const body = 'const f = (function () { return 1; }).bind(this);\n';
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'rslint-bom-multi-'));
    try {
      await writeFile(path.join(tmp, 'tsconfig.json'), '{}');
      await writeFile(path.join(tmp, 'bind.ts'), BOM + body);
      const rslint = new Rslint({
        cwd: tmp,
        overrideConfigFile: true,
        overrideConfig: [
          {
            files: ['**/*.ts'],
            languageOptions: {
              parserOptions: { project: ['./tsconfig.json'] },
            },
            rules: { 'no-extra-bind': 'error' },
          },
        ],
        fix: true,
      });
      try {
        const results = await rslint.lintFiles('bind.ts');
        const m = results[0].messages.find((x) => x.ruleId === 'no-extra-bind');
        expect(m).toBeDefined();
        expect(m.fix).toBeDefined();
        // BOM-stripped range: applying it to the BOM-stripped body equals output
        // minus its re-prepended BOM.
        const applied =
          body.slice(0, m.fix.range[0]) +
          m.fix.text +
          body.slice(m.fix.range[1]);
        expect(results[0].output).toBe(BOM + applied);
      } finally {
        await rslint.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('lintFiles returns no result when every match is config-ignored', async () => {
    // Regression guard for the empty-lintedFiles wire case: when all glob
    // matches are excluded by config `ignores`, Go returns an empty (non-nil)
    // lintedFiles array — NOT an omitted field — so the class yields zero
    // results instead of falling back to the glob matches and seeding phantom
    // empty results.
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'rslint-ignored-'));
    try {
      await writeFile(path.join(tmp, 'tsconfig.json'), '{}');
      await writeFile(
        path.join(tmp, 'ignored.ts'),
        'let a: Array<string> = [];\n',
      );
      const rslint = new Rslint({
        cwd: tmp,
        overrideConfigFile: true,
        overrideConfig: [
          { ignores: ['ignored.ts'] },
          {
            files: ['**/*.ts'],
            languageOptions: {
              parserOptions: { project: ['./tsconfig.json'] },
            },
            rules: { '@typescript-eslint/array-type': 'error' },
            plugins: ['@typescript-eslint'],
          },
        ],
      });
      try {
        const results = await rslint.lintFiles('ignored.ts');
        expect(results).toEqual([]);
      } finally {
        await rslint.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
