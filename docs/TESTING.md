# How we write tests

## When to add a test

By default, add none. Prove a change by running it: the existing tests it touches, a look in the real app, a picture, a
review. Say in your report what you ran.

A new test is allowed only for:

1. a fault the owner reported: one test, for that fault;
2. approvals, sign-in and pairing, private data and secrets, losing data or messages, installing and updating.

Never add one for wording, counts, style classes, where a file or function stands, the changelog or docs, what a mock was
called with, another machine's timing, or our own tools (gate, CI, landing, release). A review remark earns a test only
if it is about 1 or 2. Reviewers don't ask for any other test, and "no test" is not a finding.

The total number of test lines may only go down. A change that needs a test makes room by deleting a weaker one.

## How small to make it

One test per fault, the smallest that shows it. If a function drops a message, call that function. If the message
disappears only after a reconnect, exercise the connection. Use a whole-app test only when that is where the problem
shows up.

Extend a case in the existing test file for that behavior before you add one. Check the result the owner relies on. Run
the test against the broken code to see it fail for the expected reason, then run it with the fix.

## Which tests stay

Name a fault the owner would notice that turns only this test red. If there is none, the test goes; git keeps it. Of
several tests that catch the same fault, keep the one nearest to the user.

Tests for approvals, sign-in, private data, secrets, message delivery, data loss, installing and updating stay as strict
as they are; in doubt, keep them. Never change app code to delete a test, and never weaken a test that stays.

## When a test is flaky

If the same code sometimes passes and sometimes fails because the test is
unreliable, set that test aside as soon as you spot it. Skip just that case
and record its name, the failure, and who will fix it in [FOLLOWUPS.md](FOLLOWUPS.md).
If the app itself sometimes loses a message, treat that as a product bug.

Fix what makes the result vary. For example, wait for the message to arrive
instead of sleeping for a second. Leave retries off. Remove the skip and run
the test under the conditions that exposed the failure before closing the follow-up.
