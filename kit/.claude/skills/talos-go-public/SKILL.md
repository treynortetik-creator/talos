---
name: talos-go-public
description: Make a GitHub repository public without leaking anything. Use for "make X public", "open source this", "squash it into a fresh repo" or "check for leaks first".
---
What was public once can't be taken back. That is why the old repository stays private and a fresh one with a single commit goes out.

1. Which repository, and which license? Ask if it isn't clear.
2. `bash scripts/go-public.sh check <path>` looks for keys, addresses and private paths in the files and the whole history. No GitHub account set, or another one active: it stops and says what the owner has to do. Don't switch accounts yourself, that changes it for the whole computer.
3. Offer a private word list (employer, customers, family, home town), one per line, in a file outside the repository, and check again with `TALOS_PRIVACY_DENYLIST=<file>`.
4. Read the files yourself too. The script can't judge:
   - work: customer names, internal documents, tickets, chats, budgets
   - private life: health, money, family, where they live, their day, the agent's own memory
   - leftovers: logs, notes, prompts, real values in `.env.example`, saved output in notebooks, test data made from real people
   - pictures and what is stored in them, submodules, zip and release files
5. Show what you found: file, line, what it is, what you suggest. Name what you couldn't check. Never show a key itself. A real key has to be replaced, in any case. What is only in the old history stays behind with it.
6. Fix it, write README and LICENSE, run `check` again. `bash scripts/go-public.sh plan <path> <new name>` shows what will happen, also the name and mail address everyone will see.
7. After their yes: `bash scripts/go-public.sh recreate <path> <new name> --yes-i-reviewed`, with the same `TALOS_PRIVACY_DENYLIST=<file>` in front (it scans once more). The new repository is still private.
8. "Make it public now?" After their yes: `bash scripts/go-public.sh publish <owner/repo> --yes-i-reviewed`, then `bash scripts/go-public.sh verify <owner/repo>`, and send the link.
