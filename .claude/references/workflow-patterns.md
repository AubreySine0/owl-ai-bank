# Development Workflow Patterns

Claude Code is the orchestrator. It reads the project docs, sequences phases, tracks state, handles errors, and asks clarifying questions natively.

## Workflow Selection

| Request Type | Workflow | First Phase |
|--------------|----------|-------------|
| "Implement...", "Add...", "Create..." | New Feature | `/architect` |
| "Fix...", "Debug...", "Resolve..." | Bug Fix | Diagnose with logs first |
| "Refactor...", "Clean up...", "Improve..." | Refactor | Run tests first |
| "Document...", "Update docs..." | Documentation | `/docs` |
| "Audit...", "Check security..." | Security Audit | `/review` |

## Phase Sequences

### New Feature

```
/architect ──► /spec ──► /test-gen ──► /dev ──► /review ──► /test ──► /docs
```

If `/architect` surfaces unknowns (unfamiliar APIs, ambiguous behavior), spike them first before writing the spec.

### Bug Fix

```
Check logs ──► diagnose ──► test-gen (regression) ──► /dev ──► /review ──► /test
```

Form a hypothesis and verify with data before attempting fixes. Don't shotgun-debug.

### Refactor

```
/test ──► /architect ──► /dev ──► /review ──► /test
```

### Documentation

```
/docs
```

## Terminal Steps

All workflows that produce code changes should end with a commit. Commit atomic units of functionality with clear imperative-mood messages. Don't wait until everything is done.

## Context Handoff Between Phases

When moving between phases, carry forward key context:

- `<prior_phase source="architect">` — Architecture decisions, selected patterns
- `<prior_phase source="spec">` — Specification summary, acceptance criteria
- `<prior_phase source="test-gen">` — Test file paths, key test cases
- `<user_request>` — Original user request (preserve through entire pipeline)
