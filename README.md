# dsh-plugin-github-repos

Read-only GitHub repository tools for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).

The plugin registers three model-facing tools so agents can look up GitHub repositories without leaving the harness:

| Tool | What it does |
| --- | --- |
| `github_search_repos` | Search repositories with GitHub search syntax (`topic:`, `language:`, `stars:`, `user:`, …). Returns name, description, stars, language, topics, and URL. |
| `github_get_repo` | Read one repository: description, stars, forks, open issues, language, license, topics, default branch, homepage, and activity timestamps. |
| `github_get_readme` | Read a repository's README as text. Long READMEs are truncated at 12,000 characters; `ref` reads a specific branch, tag, or commit. |

All three tools call the public [GitHub REST API](https://docs.github.com/rest) and use only `GET` requests.

## Install

The plugin is a DSH bundle: a package whose `package.json` declares `dsh.bundle.patch`. Install the local directory in one of two ways:

1. **Plugins UI** — open **Plugins** → **Add plugin** and choose this directory.
2. **Agent tool** — ask the agent to install the bundle with `plugin_manager` `install_bundle` and the absolute path to this directory.

The plugin is enabled when installed. New DSH sessions receive the three tools; an existing session picks them up on its next step.

## Configuration

A token is optional. Without one, requests are unauthenticated and limited to 60 requests per hour; with a token the limit is 5,000 per hour, and private repositories the token can read become available.

The plugin reads the token from, in order:

1. the bundle row's `config.token`
2. the `GITHUB_TOKEN` environment variable
3. the `GH_TOKEN` environment variable

Prefer the environment variable for a machine-wide token. A token stored in the profile's `cordis.patch.yml` is plaintext:

```yaml
- insert:
    - id: github-repos
      name: 'dsh-plugin-github-repos'
      config:
        token: ghp_your_token_here
```

After changing a row's `config.token`, restart DSH or reload the plugin so `apply` rebuilds its credentials.

## Behavior and limits

- The plugin is **read-only**: it never creates, edits, deletes, or comments on GitHub resources.
- It sends the repository search query and owner/repository names to `api.github.com`; nothing else leaves the machine.
- Requests time out after 15 seconds. Cancellation of the tool call aborts the HTTP request.
- Rate-limit and HTTP failures surface as tool errors with the GitHub error message; an exhausted rate limit reports the reset time.
- Turning the plugin off removes the tools from the agent and issues no further requests.

## Development

The package is plain ESM (`index.js`); there is no build step and no runtime dependency.

- Host entry: `index.js` (`apply(ctx, config)` registers the three tools on `ctx.tools`).
- Bundle patch: `cordis.patch.yml` inserts the `github-repos` row.
- Display metadata: `locale/en.json`, `locale/zh.json`, and `icon.svg`.

To verify a change locally, reinstall the bundle and ask the agent to call each tool once; the plugin manager reports activation failures, and `github_get_repo` on a repository that does not exist is a quick check that error handling is wired up.

## License

[MIT](LICENSE) © 2026 yebing137-cmd
