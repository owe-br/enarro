# GitHub automation

## Pull requests

`ci.yml` typechecks the packages a ready pull request changes, and the root scripts. Drafts are skipped. CI doesn't run tests, lint, format checks or builds: run those before you push (see [AGENTS.md](../AGENTS.md)).

When the typecheck passes, a pull request from this repository is squash-merged, unless it is a draft or has the `hold` label. If the site changed since its last deploy, the site deploy starts. A pull request from a fork gets a read-only token and no secrets, and a maintainer merges it.

A direct push to `main` starts nothing.

## Site

`deploy-site.yml` runs from the Actions tab or after a merge. It builds `apps/site`, uploads it to Cloudflare Pages and checks the uploaded files on the deploy's own address.

## Releases

A tag `ext-v<version>` starts `release-extension.yml`. It checks that every manifest names that version, packs the extension zip and the MCP bundle, attaches both to the GitHub release, publishes `enarro-mcp` to npm and updates the MCP Registry.

`bun run release patch` prepares the version, the commit and the tag. Sending the zip to the Chrome Web Store is done by hand.

## Secrets and variables

| Kind     | Name                    | Used for                                                                 |
| -------- | ----------------------- | ------------------------------------------------------------------------ |
| Secret   | `CLOUDFLARE_API_TOKEN`  | Site deploy. Needs Cloudflare Pages: Edit                                |
| Secret   | `CLOUDFLARE_ACCOUNT_ID` | Site deploy                                                              |
| Secret   | `NPM_TOKEN`             | Publishing `enarro-mcp`. Not needed when that version is already on npm  |
| Secret   | `MCP_REGISTRY_KEY`      | Signs the MCP Registry entry for `enarro.app`. Skipped when it isn't set |
| Variable | `CI_RUNNER`             | Another runner. Defaults to `ubuntu-24.04`                               |
