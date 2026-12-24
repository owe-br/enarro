# GitHub automation

## Pull requests

`ci.yml` typechecks the packages a ready pull request changes, and the root scripts. Drafts are skipped. CI doesn't run tests, lint, format checks or builds: run those before you push (see [AGENTS.md](../AGENTS.md)).

When the typecheck passes, a pull request from this repository is squash-merged, unless it is a draft or has the `hold` label. If the site changed since its last deploy, the site deploy starts. A pull request from a fork gets a read-only token and no secrets, and a maintainer merges it.

A direct push to `main` starts nothing.

## Site

`deploy-site.yml` runs from the Actions tab or after a merge. It builds `apps/site`, uploads it to Cloudflare Pages and checks the uploaded files on the deploy's own address.

## Releases

`bun run release patch` prepares the version, the commit and the tag. `git push --atomic --follow-tags origin main` sends them (`--atomic` keeps the tag back when `main` is refused), and the tag `ext-v<version>` starts `release-extension.yml`. It:

1. checks that every manifest names that version and packs the extension zip and the MCP bundle
2. attaches both to the GitHub release
3. publishes `enarro-mcp` to npm
4. publishes `io.github.owe-br/enarro` to the MCP Registry
5. copies `plugin/` and the registry entry to [owe-br/plugins](https://github.com/owe-br/plugins)

If a step fails, fix the cause and run the failed job again: what is already published is skipped. Sending the zip to the Chrome Web Store is done by hand.

npm and the MCP Registry need no secret. npm trusts this repository and this workflow file (npmjs.com, `enarro-mcp`, Settings, Trusted Publisher), so renaming the file or moving the repository means setting that again. Allow `npm publish` there, and release within 2 days: npm drops a new publisher that has not published by then. The registry gives the `io.github.owe-br` names to repositories of this organization.

## Addresses

The site is https://enarro.owe.com.br. The old address, enarro.app, sends each path to the same path on the new one until it expires on 2027-10-25. The rule lives in Cloudflare, on the enarro.app zone.

The old registry name, `app.enarro/enarro`, is marked deprecated and points to the new one. Before that day, mark it deleted, with the key for enarro.app. Whoever registers the domain next can publish under it.

## Secrets and variables

| Kind     | Name                    | Used for                                                                                                |
| -------- | ----------------------- | ------------------------------------------------------------------------------------------------------- |
| Secret   | `CLOUDFLARE_API_TOKEN`  | Site deploy. Needs only Cloudflare Pages: Edit                                                          |
| Secret   | `CLOUDFLARE_ACCOUNT_ID` | Site deploy                                                                                             |
| Secret   | `PLUGINS_DEPLOY_KEY`    | Writes the plugin to owe-br/plugins. A deploy key of that repository only                               |
| Variable | `CI_RUNNER`             | Another runner for CI and the site deploy. Defaults to `ubuntu-24.04`. Releases always use GitHub's own |
