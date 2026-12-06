import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateBranchName,
  COMMIT_MESSAGE,
  PULL_REQUEST_BODY,
  APPROVAL_MESSAGE,
  REPO_NAME,
  GIT_USER_NAME,
  mergePr,
  updatePr,
  writeGithubOutput,
} from '../scripts/open_pr.ts';

describe('open_pr', () => {
  it('generates branch names matching autopr/<hex> format', () => {
    const branch1 = generateBranchName();
    const branch2 = generateBranchName();
    expect(branch1).toMatch(/^autopr\/[0-9a-f]{32}$/);
    expect(branch2).toMatch(/^autopr\/[0-9a-f]{32}$/);
    expect(branch1).not.toBe(branch2);
  });

  it('maintains expected PR metadata constants', () => {
    expect(COMMIT_MESSAGE).toBe('chore: Automated update of discovery documents');
    expect(PULL_REQUEST_BODY).toBe('Automatically created by the update_disco script.');
    expect(APPROVAL_MESSAGE).toBe('Rubber-stamped automated update of discovery documents!');
    expect(REPO_NAME).toBe('max-ostapenko/google-cloud-radar');
    expect(GIT_USER_NAME).toBe('max-ostapenko');
  });

  it('exports mergePr and aliases updatePr to mergePr', () => {
    expect(typeof mergePr).toBe('function');
    expect(updatePr).toBe(mergePr);
  });

  it('writes pr_merged output when GITHUB_OUTPUT path is provided', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-pr-test-'));
    const outFile = path.join(tmpDir, 'github_output');
    try {
      writeGithubOutput('pr_merged', 'true', outFile);
      writeGithubOutput('pr_merged', 'false', outFile);
      expect(fs.readFileSync(outFile, 'utf-8')).toBe('pr_merged=true\npr_merged=false\n');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
