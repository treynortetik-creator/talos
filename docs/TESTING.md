# How we write tests

## When to add a test

Add a permanent test only for a bug the owner reported, a bug with serious
consequences, or a feature that would otherwise have no test at all. Serious
means lost data or messages, sign-in or pairing, approvals (someone approving
another owner's request) or private data.
First check whether an existing test already catches it. For any bug fix, show
in the PR how you reproduced the problem and what happened after the fix.

## How small to make it

Use the smallest test that shows the bug. If a function drops a message, call
that function. If the message disappears only after a reconnect, exercise the
connection. Use a whole-app test only when that is where the problem shows up.

Start in the existing test file for that behavior. One example is enough if it
catches the failure. Check the result the owner relies on. Run the test against
the broken code to see it fail for the expected reason, then run it with the fix.

## When a test is flaky

If the same code sometimes passes and sometimes fails because the test is
unreliable, set that test aside as soon as you spot it. Skip just that case
and record its name, the failure, and who will fix it in [FOLLOWUPS.md](FOLLOWUPS.md).
If the app itself sometimes loses a message, treat that as a product bug.

Fix what makes the result vary. For example, wait for the message to arrive
instead of sleeping for a second. Leave retries off. Remove the skip and run
the test under the conditions that exposed the failure before closing the follow-up.
