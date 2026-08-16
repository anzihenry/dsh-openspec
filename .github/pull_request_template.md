## Summary

<!-- What does this PR do, and why? One or two sentences. -->

## Change type

- [ ] Bug fix
- [ ] New capability (skill / tool / config)
- [ ] Docs
- [ ] Tests / CI
- [ ] Bundled OpenSpec skills sync (upstream `skills/` refresh)

## Details

<!-- For behavior changes: which skill or `openspec_*` tool is affected, what
the new contract is (arguments, return shape), and any config changes. -->

## Verification

- [ ] `cd plugins/dsh-openspec && npm test` passes (unit tests, 13 cases)
- [ ] Headless E2E: plugin loads in a profile, `openspec-*` skills appear in the
      catalog, `openspec_*` tools are registered, `openspec_context` works
- [ ] Docs updated (README / design doc) if user-facing behavior changed

## Notes for reviewers

<!-- Anything ambiguous, decisions taken, or follow-up work. -->

## Related

<!-- Issue links, e.g. "Closes #12". -->
