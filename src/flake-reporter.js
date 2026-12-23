import { relative } from 'node:path';

// A machine-readable stream: no test stdout, stack traces, or environment data.
export default async function* reporter(events) {
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details.type === 'suite') continue;
    const error = data.details.error;
    const code = error?.cause?.code ?? error?.code;
    const row = {
      file: relative(process.cwd(), data.file).replaceAll('\\', '/'), line: data.line,
      name: data.name, result: type === 'test:pass' ? 'pass' : 'fail',
      skipped: Boolean(data.skip || data.todo), code, failure: error?.failureType,
    };
    yield JSON.stringify(row) + '\n';
  }
}
