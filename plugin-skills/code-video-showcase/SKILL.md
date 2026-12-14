---
name: code-video-showcase
description: Use for deterministic code-rendered video, Studio workflows, Browser/Bot automation, QA, attestation and verifiable delivery with CVS.
---

# CVS Verifiable Video

The canonical CVS skill is at `../../SKILL.md` relative to this file. Read it before choosing a route, then load only the referenced chapter you need.

Fast routes:

- Compile: `references/skill-compiler-entry.md`
- QA and evidence: `references/skill-qa.md`
- Delivery: `references/skill-deliverables.md`
- Browser/Bot: `references/skill-browser.md`

Non-negotiable delivery chain: `lint → build --strict → qa → attest → attest --verify`. Never skip a failed gate or claim evidence that was not generated.
