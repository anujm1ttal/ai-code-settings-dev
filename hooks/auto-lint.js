#!/usr/bin/env node
/**
 * Claude Code — PostToolUse Hook: Auto-Lint (Loud Feedback, No Auto-Fix)
 *
 * Detects the file type after an edit and runs the appropriate linter.
 * Reports violations back to Claude via the documented PostToolUse schema: stdout
 *   { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }
 * with exit 0. A bare top-level additionalContext is dropped by the harness.
 * The hook itself never modifies files — it injects a loop-closing directive
 * telling Claude to fix the reported issues before proceeding (LH-1 T1).
 *
 * Fail-open: linter failures are reported, never block work.
 */

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const DEFAULT_TIMEOUT_MS = 15000;
const TIMEOUT_MS = Number(process.env.AUTO_LINT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

const LINTER_MAP = {
  '.py': {
    name: 'ruff',
    build: (file) => ({ cmd: 'ruff', args: ['check', file] }),
    detect: () => commandExists('ruff'),
  },
  '.ts': {
    name: 'tsc',
    build: () => ({ cmd: 'npx', args: ['tsc', '--noEmit'] }),
    detect: (cwd) => fs.existsSync(path.join(cwd, 'tsconfig.json')),
  },
  '.tsx': {
    name: 'tsc',
    build: () => ({ cmd: 'npx', args: ['tsc', '--noEmit'] }),
    detect: (cwd) => fs.existsSync(path.join(cwd, 'tsconfig.json')),
  },
  '.js': {
    name: 'eslint',
    build: (file) => ({ cmd: 'npx', args: ['eslint', file] }),
    detect: (cwd) => (
      fs.existsSync(path.join(cwd, '.eslintrc.json')) ||
      fs.existsSync(path.join(cwd, '.eslintrc.js')) ||
      fs.existsSync(path.join(cwd, 'eslint.config.js'))
    ),
  },
};

function commandExists(cmd) {
  try {
    const which = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(which, [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Ruff/eslint/tsc diagnostics are one per line in the form `path:line:col: ...`.
// Cheap heuristic count — not authoritative, just a loop-closing signal.
function countIssues(output) {
  const matches = output.match(/^\S+:\d+:\d+:/gm);
  return matches ? matches.length : null;
}

// Lazy-required and independently try/catch-wrapped (not a top-level
// require) so a bug in the logger can only ever be swallowed here — it can
// never crash this file before the additionalContext output above it is
// written (LH-3 T1b, Hard Rule 1).
function logGateSafe(params) {
  try {
    require('./lib/gate-log').logGateEvent(params);
  } catch {
    // Logging must never affect this hook's decision or exit code.
  }
}

// Same lazy-required, independently wrapped discipline as logGateSafe, for
// the once-per-session heartbeat (HFO-1 T4).
function logPassSafe(params) {
  try {
    require('./lib/gate-log').logPassOnce(params);
  } catch {
    // Logging must never affect this hook's decision or exit code.
  }
}

function runLinter(cmd, args, cwd) {
  try {
    const output = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf-8',
      timeout: TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { success: true, output: output.trim() };
  } catch (err) {
    // No exit status means the linter timed out or never started, so there is
    // no verdict on the file.
    if (typeof err.status !== 'number') {
      const reason = err.code === 'ETIMEDOUT'
        ? `timed out after ${TIMEOUT_MS} ms`
        : `could not run (${err.code || err.signal})`;
      return { success: false, notRun: reason };
    }
    // Linter found issues (non-zero exit) — this is expected
    const stdout = (err.stdout || '').trim();
    const stderr = (err.stderr || '').trim();
    return { success: false, output: stdout || stderr || 'Linter reported issues.' };
  }
}

function main() {
  try {
    let input = '';
    try {
      input = fs.readFileSync(0, 'utf-8');
    } catch {
      process.exit(0);
    }

    let data;
    try {
      data = JSON.parse(input);
    } catch {
      process.exit(0);
    }

    const toolInput = data.tool_input || {};
    const filePath = toolInput.file_path || toolInput.path || toolInput.filePath || '';
    const cwd = data.cwd || process.cwd();

    if (!filePath) {
      // Could-not-evaluate path (note vocabulary, HFO-1-Plan.md §3): no file
      // path in tool_input — the linter never ran, there was no target (R5).
      logPassSafe({ hook: 'auto-lint', event: 'PostToolUse', tool: data.tool_name, ruleId: 'auto-lint', cwd, sessionId: data.session_id, note: 'no-file-path' });
      process.exit(0);
    }

    const ext = path.extname(filePath).toLowerCase();
    const linter = LINTER_MAP[ext];

    if (!linter) {
      // Could-not-evaluate path: no linter is mapped for this extension — the
      // linter never ran, no check exists for this file type (R5).
      logPassSafe({ hook: 'auto-lint', event: 'PostToolUse', tool: data.tool_name, ruleId: 'auto-lint', cwd, sessionId: data.session_id, note: 'no-linter-mapped' });
      process.exit(0); // No linter configured for this file type
    }

    if (!linter.detect(cwd)) {
      // Could-not-evaluate path: the mapped linter isn't installed on this
      // machine — the linter never ran, semantically identical to
      // task-diff-guard.js's 'no-transcript' (R5).
      logPassSafe({ hook: 'auto-lint', event: 'PostToolUse', tool: data.tool_name, ruleId: 'auto-lint', cwd, sessionId: data.session_id, note: 'linter-unavailable' });
      process.exit(0); // Linter tool not available
    }

    const { cmd, args } = linter.build(filePath, cwd);
    const result = runLinter(cmd, args, cwd);

    if (result.notRun) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: `Claude Code Auto-Lint (${linter.name}) ${result.notRun}; file not checked.`,
        },
      }));
      logPassSafe({ hook: 'auto-lint', event: 'PostToolUse', tool: data.tool_name, ruleId: 'auto-lint', cwd, sessionId: data.session_id, note: 'linter-did-not-run' });
    } else if (!result.success && result.output) {
      const count = countIssues(result.output);
      const countLabel = count !== null ? `, ${count} issue${count === 1 ? '' : 's'}` : '';
      const output = {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: [
            `Claude Code Auto-Lint (${linter.name}${countLabel}) — issues found:`,
            '```',
            result.output.substring(0, 2000), // Cap output length
            '```',
            'Fix before proceeding.',
          ].join('\n'),
        },
      };
      process.stdout.write(JSON.stringify(output));
      logGateSafe({
        hook: 'auto-lint',
        event: 'PostToolUse',
        decision: 'nag',
        tool: data.tool_name,
        ruleId: 'auto-lint',
        cwd,
      });
    } else {
      // Evaluated-nothing path: the linter actually ran and found nothing to
      // report — a real evaluation, not a bailout (R5). This is the else of
      // the nag condition above, so the two can never both fire for one
      // invocation.
      logPassSafe({ hook: 'auto-lint', event: 'PostToolUse', tool: data.tool_name, ruleId: 'auto-lint', cwd, sessionId: data.session_id, note: 'lint-clean' });
    }

    process.exit(0);

  } catch (err) {
    process.stderr.write(`[claude-code/auto-lint] Error: ${err.message}\n`);
    process.exit(0);
  }
}

main();
