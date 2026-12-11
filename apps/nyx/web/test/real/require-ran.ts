// A reporter that fails the run when no test passed: all skipped (a group list that matched nothing) or none found is not a green run.
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';

export const noneRan = (passed: number): boolean => passed === 0;

export default class RequireRan implements Reporter {
  private passed = 0;
  onTestEnd(_test: TestCase, result: TestResult): void {
    if (result.status === 'passed') this.passed++;
  }
  async onEnd(result: FullResult): Promise<{ status: 'failed' } | undefined> {
    if (result.status === 'passed' && noneRan(this.passed)) {
      console.error('No test ran (every test was skipped, or none was found): that proves nothing. Check NYX_REAL_ROUTES.');
      return { status: 'failed' };
    }
    return undefined;
  }
}
