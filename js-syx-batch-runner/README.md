# js-syx-detection batch runner

This runner measures clone, checkout, dependency installation, build, and test-command wall time separately. It supports both remote Git repositories and the current checked-out repository (`repository_url=local`).

## Smoke test (no external package installation)

Run from the root of the `js-env-flakiness-experiments` repository:

```bash
node js-syx-batch-runner/Run-JsSyxBatch.cjs \
  --manifest js-syx-batch-runner/targets-smoke.csv \
  --target smoke-node-001 \
  --repeat 3 \
  --output-dir results \
  --work-dir .work
```

The smoke test executes exactly one `node:test` case per repetition. It is for validating the runner and GitHub Actions workflow only; do not use its timing as a representative estimate for the research dataset.

## Remote project rows

The manifest columns are compatible with the existing experiment schema, with one optional additional column, `test_count`:

```csv
target_id,project_type,repository_url,commit_sha,project_directory,test_file,test_runner,runtime_mode,install_command,build_command,test_command,test_count
```

For remote projects, use the repository URL and a full commit SHA. For a project already checked out in the current working directory, use `repository_url=local` and leave `commit_sha` empty (or use `HEAD`).

`test_command` must select the test(s) being measured. Set `test_count` to the number of individual test cases executed by one invocation of that command. `--repeat N` repeats the command N times. The report calculates:

`average_seconds_per_test = total_test_command_seconds / (repeat_count * test_count)`

Install and build times are reported separately and are not divided by the test count. Commands are executed through the operating-system shell; only use manifest files that you trust.

Remote clones are removed after the run by default. Use `--keep-work` to preserve them for debugging. Logs and JSON/CSV summaries are saved in the output directory.
