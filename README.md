# Xray Test Execution Upload

GitHub Action that uploads test results to **Xray Cloud** (Jira). Every run creates one **new**
Test Execution; existing ones are never changed. No dependencies, no build step.

## Setup

1. In Jira, create an API key under *Apps → Xray → API Keys*. Its user must be allowed to create issues in the project.
2. In the GitHub repository that runs the tests, add the secrets `XRAY_CLIENT_ID` and `XRAY_CLIENT_SECRET`.
3. If this repository is private, allow access under *Settings → Actions → General → Access*.
   Private actions can only be used by repositories of the same owner or organization.

## Usage

```yaml
- run: npx cypress run --reporter junit --reporter-options "mochaFile=results/[hash].xml"

- name: Upload results to Xray
  if: ${{ !cancelled() }}   # also upload when tests failed
  uses: jgr712/ela-gittojira-plugin@v1
  with:
    client-id: ${{ secrets.XRAY_CLIENT_ID }}
    client-secret: ${{ secrets.XRAY_CLIENT_SECRET }}
    project-key: SDW
    results: results/*.xml
    jira-url: https://elacontainer.atlassian.net
```

For Cucumber, set `format: cucumber` and point `results` to the JSON report. With
`@badeball/cypress-cucumber-preprocessor`, enable it in `package.json`:

```json
"cypress-cucumber-preprocessor": { "json": { "enabled": true, "output": "results/cucumber.json" } }
```

Remove `cypress-xray-plugin` uploads from a project that uses this action, or each run is reported twice.

## Which Xray test gets the result?

| Report | Link to an existing test | Without a link |
|---|---|---|
| JUnit | Put `@SDW-169` in the test name: `it('shows the button @SDW-169', ...)` | Xray matches by class name + test name, and creates the test if there is none |
| Cucumber | Tag the scenario `@SDW-169` or `@TEST_SDW-169` | Handled by Xray |

The key must belong to an Xray **Test**, not a story. A plain `SDW-169` without `@` is ignored.

## Screenshots of failed tests

`cypress run` takes a screenshot whenever a test fails. The action finds it in `cypress/screenshots`
and attaches it as evidence to that test's run inside the Test Execution. No configuration is needed.

- With retries, the screenshot of every attempt is attached. Tests that pass in the end get none.
- Screenshots taken with `cy.screenshot()` are not uploaded.
- If `screenshotOnRunFailure` is `false` in the Cypress config, there is nothing to upload.
- At most 50 MB of screenshots are uploaded per run. The log warns if some were left out.
- Everyone who can see the Test Execution can see the screenshots.
- Cucumber: `@badeball/cypress-cucumber-preprocessor` already puts screenshots into its JSON report.

## Inputs

| Input | Required | Default |
|---|---|---|
| `client-id`, `client-secret` | yes | |
| `project-key` | yes | |
| `results` | yes | Paths or globs, one per line |
| `format` | | `junit`; also `cucumber`, `xray`, `behave`, `testng`, `nunit`, `xunit`, `robot` (the last four: one file per run) |
| `screenshots` | | `cypress/screenshots`; `false` turns the upload off |
| `summary` | | `<workflow> #<run> (<branch>)` |
| `description` | | Repository, branch, commit, actor, run link |
| `test-plan-key` | | |
| `test-environments` | | Comma-separated |
| `issue-type` | | `Test Execution` (change it if the type is named differently in your Jira) |
| `extra-fields` | | JSON with more Jira fields, e.g. `{"labels":["ci"]}` |
| `jira-url` | | Only used for links |
| `xray-url` | | `https://xray.cloud.getxray.app` |

Outputs: `test-execution-key`, `test-execution-url`.

With a job matrix, each job that uses the action creates its own Test Execution. For a single one,
upload the reports as artifacts and run the action once in a final job.

## Command line

```sh
XRAY_CLIENT_ID=... XRAY_CLIENT_SECRET=... \
  node src/index.js --project-key SDW --results 'results/*.xml'
```

Options have the same names as the inputs.

## Development

`npm test` runs the action against a fake Xray server.
