// Runs scripts/check-compose-isolation.mjs against fixture directories: copies of the
// shipped compose files, .relay.yml and Makefile, with one text mutation each. CI only runs
// the guard on the shipped files, so without these a disabled check goes unnoticed.
//
// The guard resolves the files with `docker compose config`, so the tests need the docker
// CLI with the compose plugin (no daemon). They skip when it is absent; CI has it.
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const GUARD = path.join(ROOT, 'scripts/check-compose-isolation.mjs');
const COPIED = [
  'docker-compose.yml',
  'docker-compose.traefik.yml',
  'docker-compose.dev.yml',
  '.relay.yml',
  'Makefile',
];
const PROD_FILES = ['docker-compose.yml', 'docker-compose.traefik.yml'] as const;

const dockerCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
const hasCompose = dockerCompose.status === 0;
const describeIfCompose = hasCompose ? describe : describe.skip;
if (!hasCompose) {
  console.warn(
    'check-compose-isolation tests skipped: the docker CLI with the compose plugin is not available',
  );
}

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

type Mutation = (text: string) => string;

// A directory with the shipped files, each `[file, mutate]` pair applied to its file.
function fixtureMany(mutations: Array<[string, Mutation]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depsight-compose-guard-'));
  tmpDirs.push(dir);
  for (const name of COPIED) fs.copyFileSync(path.join(ROOT, name), path.join(dir, name));
  for (const [file, mutate] of mutations) {
    const target = path.join(dir, file);
    const before = fs.readFileSync(target, 'utf8');
    const after = mutate(before);
    // A mutation that changes nothing would make its test pass for the wrong reason.
    expect(after, `mutation left ${file} unchanged`).not.toBe(before);
    fs.writeFileSync(target, after);
  }
  return dir;
}

// A directory with the shipped files, `file` mutated by `mutate`.
function fixture(file: string | null, mutate?: Mutation): string {
  return fixtureMany(file !== null && mutate ? [[file, mutate]] : []);
}

// The guard as a child with a hard timeout and stdin closed. It runs at a low priority
// (nice): its many docker CLI launches would otherwise starve the timing-sensitive
// process-spawning tests that run in parallel with this file.
// extraEnv is exported to the guard on top of the test process's environment.
function runGuard(dir: string, extraEnv: Record<string, string> = {}) {
  // The guard scrubs the environment of its `docker compose config` child, so what this
  // machine exports (DATABASE_URL included) must not change a verdict: it is left in place
  // here, and the scrub tests below export their own values.
  const env = { ...process.env, ...extraEnv };
  const result = spawnSync('nice', ['-n', '15', 'node', GUARD, dir], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// The guard run as `node <scriptPath> <dir>`, where `scriptPath` may be a symlink into
// scripts/ or a symlink to the script file, to pin the entry point on the path as typed.
// Same spawn style as runGuard.
function runGuardAt(scriptPath: string, dir: string) {
  const result = spawnSync('nice', ['-n', '15', 'node', scriptPath, dir], {
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 60_000,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// Replace the first occurrence of `from`; a mutation whose anchor vanished throws.
const replaceFirst =
  (from: string, to: string): Mutation =>
  (text) => {
    if (!text.includes(from)) throw new Error(`mutation anchor not found: ${from}`);
    // A function replacer: a string `to` would read `$$` and `$&` as replacement patterns.
    return text.replace(from, () => to);
  };

// Every occurrence of `from` goes to `to`; an anchor that is not there throws.
const replaceEvery =
  (from: string, to: string): Mutation =>
  (text) => {
    if (!text.includes(from)) throw new Error(`mutation anchor not found: ${from}`);
    return text.split(from).join(to);
  };

describeIfCompose('check-compose-isolation guard', () => {
  it('passes on the shipped compose files', () => {
    const result = runGuard(fixture(null));
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('compose isolation check passed');
  });

  // Each guard run resolves five compose files through `docker compose config`, so mutations
  // on different lines of the same file share one run (the guard reports every failure),
  // while mutations of one line or one shared anchor get a run of their own.
  // [name, mutation, every failure message expected from the app or db service]
  const cases: Array<[string, Mutation, string[]]> = [
    [
      'several independent breakages at once',
      (text) =>
        [
          replaceFirst(
            '    mem_limit: 512m\n    logging: *default-logging\n',
            '    mem_limit: 512m\n',
          ),
          replaceFirst('    mem_limit: 1536m\n', ''),
          replaceFirst('127.0.0.1:3000/api/health', '127.0.0.1:3000/'),
          replaceFirst('r.ok ? 0 : 1', 'r.status < 600 ? 0 : 1'),
          replaceFirst('      start_period: 40s\n', ''),
          replaceFirst('      retries: 5\n', ''),
          replaceFirst('condition: service_healthy', 'condition: service_started'),
        ].reduce((acc, mutate) => mutate(acc), text),
      [
        'db has no json-file logging block (driver is unset)',
        'app has no memory limit (mem_limit)',
        'app healthcheck does not probe /api/health',
        'app healthcheck does not fail on a non-2xx answer',
        'app healthcheck has no start_period, so a cold start counts as failures',
        'app healthcheck sets no retries',
        'app does not wait for db with depends_on condition service_healthy',
      ],
    ],
    [
      'a logging block with another driver',
      replaceFirst('  driver: json-file\n', '  driver: local\n'),
      ['app has no json-file logging block (driver is local)'],
    ],
    [
      'a logging block without max-file',
      replaceFirst('    max-file: "3"\n', ''),
      ['app logging has no max-size and max-file, so its log is never rotated'],
    ],
    [
      'a logging block without max-size',
      replaceFirst('    max-size: "10m"\n', ''),
      ['app logging has no max-size and max-file, so its log is never rotated'],
    ],
    [
      'a db without mem_limit',
      replaceFirst('    mem_limit: 512m\n', ''),
      ['db has no memory limit (mem_limit)'],
    ],
    [
      'a disabled app healthcheck',
      replaceFirst('      start_interval: 2s\n', '      start_interval: 2s\n      disable: true\n'),
      ['app has no healthcheck'],
    ],
    [
      'a healthcheck with a zero start_period',
      replaceFirst('      start_period: 40s\n', '      start_period: 0s\n'),
      ['app healthcheck has no start_period, so a cold start counts as failures'],
    ],
    [
      'a healthcheck without start_interval',
      replaceFirst('      start_interval: 2s\n', ''),
      ['app healthcheck sets no start_interval'],
    ],
    [
      'an app without an explicit heap size',
      replaceFirst('      - NODE_OPTIONS=--max-old-space-size=1024\n', ''),
      ['app sets no heap size (NODE_OPTIONS=--max-old-space-size=<MiB>)'],
    ],
    [
      'an app heap at its memory limit',
      replaceFirst('--max-old-space-size=1024', '--max-old-space-size=1536'),
      ['app heap of 1536 MiB is not below its memory limit'],
    ],
  ];

  // The combined case runs on both production files, the single-line cases on the hosted
  // one: both files carry the same lines, and every guard run costs five docker CLI calls.
  const [combined, ...single] = cases;
  for (const file of PROD_FILES) {
    it(`fails on ${combined[0]} in ${file}`, () => {
      const result = runGuard(fixture(file, combined[1]));
      for (const message of combined[2]) expect(result.stderr).toContain(`${file}: ${message}`);
      expect(result.status).toBe(1);
      // A failure of this file is not reported under the other file's name.
      const other = PROD_FILES.find((name) => name !== file) as string;
      expect(result.stderr).not.toContain(`${other}: `);
    });
  }

  it.each(single)('fails on %s in the hosted file', (_name, mutate, messages) => {
    const result = runGuard(fixture('docker-compose.traefik.yml', mutate));
    for (const message of messages) {
      expect(result.stderr).toContain(`docker-compose.traefik.yml: ${message}`);
    }
    expect(result.status).toBe(1);
  });

  // The probe must fail on the answer's status. The mutations all rewrite one line of the
  // hosted file, the same line in the other file is identical.
  describe('the healthcheck verdict', () => {
    const file = 'docker-compose.traefik.yml';

    it.each([
      'r.status >= 200 && r.status < 300 ? 0 : 1',
      'r.status >= 200 && r.status <= 299 ? 0 : 1',
    ])('accepts the explicit 2xx test %s instead of r.ok', (test) => {
      const result = runGuard(fixture(file, replaceFirst('r.ok ? 0 : 1', test)));
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    });

    it.each([
      'r.status >= 200 ? 0 : 1',
      'r.status >= 200 && r.status < 600 ? 0 : 1',
      'r.status >= 200 && r.status <= 300 ? 0 : 1',
      '0',
    ])('rejects the test %s that does not stop at 299', (test) => {
      const result = runGuard(fixture(file, replaceFirst('r.ok ? 0 : 1', test)));
      expect(result.stderr).toContain(`${file}: app healthcheck does not fail on a non-2xx answer`);
      expect(result.status).toBe(1);
    });
  });

  // The isolation predicates. Each run resolves five compose files, so independent
  // breakages of one file share a run; every message is asserted with its file prefix.
  const HOSTED = 'docker-compose.traefik.yml';
  const PLAIN = 'docker-compose.yml';
  const expectFailure = (result: ReturnType<typeof runGuard>, file: string, messages: string[]) => {
    for (const message of messages) expect(result.stderr).toContain(`${file}: ${message}`);
    expect(result.stderr).not.toContain('TypeError');
    expect(result.status).toBe(1);
  };

  // The app and every database service must carry a CPU limit (cpus or the deploy
  // form); a one-shot like migrate needs none. The shipped files set cpus: 1.0 on app
  // and db; `docker compose config` drops a written zero, so the zero fixture proves
  // that a service resolving to no CPU limit never passes, however the zero was written.
  describe('the CPU limits', () => {
    it.each(PROD_FILES)('ships cpus: 1.0 on app and db in %s', (file) => {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      expect(text.split('    cpus: 1.0\n').length - 1).toBe(2);
    });

    it.each(PROD_FILES)('fails when app and db lose cpus in %s', (file) => {
      const result = runGuard(fixture(file, replaceEvery('    cpus: 1.0\n', '')));
      expectFailure(result, file, ['app has no CPU limit (cpus)', 'db has no CPU limit (cpus)']);
    });

    it.each(PROD_FILES)('fails on cpus: 0 for app and db in %s', (file) => {
      const result = runGuard(fixture(file, replaceEvery('    cpus: 1.0\n', '    cpus: 0\n')));
      expectFailure(result, file, ['app has no CPU limit (cpus)', 'db has no CPU limit (cpus)']);
    });

    // The rule holds every database service, not only the one named db: a second
    // postgres service without cpus fails the same way (on db-internal, internal and
    // project-scoped, with logging, memory and an allowed capability, so the CPU line is its
    // only failure).
    it('fails on a postgres service without cpus in the hosted file', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          text.replace(
            '\nvolumes:\n',
            [
              '',
              '  pg-extra:',
              '    image: postgres:16-alpine',
              '    mem_limit: 512m',
              '    logging: *default-logging',
              '    shm_size: 128m',
              '    pids_limit: 256',
              '    security_opt: [no-new-privileges:true]',
              '    cap_drop: [ALL]',
              '    cap_add: [CHOWN]',
              '    networks:',
              '      - db-internal',
              '',
              'volumes:',
              '',
            ].join('\n'),
          ),
        ),
      );
      expectFailure(result, HOSTED, ['pg-extra has no CPU limit (cpus)']);
      expect(result.stderr).toContain('compose isolation check failed (1)');
    });

    // The fallbacks read deploy.resources.limits: here the app's CPU, memory and process
    // limits live only there. Compose refuses a deploy.resources.limits block next to a
    // top-level cpus, mem_limit or pids_limit that it does not repeat, so all three move
    // together; the deploy memory resolves to a numeric string, which the memory rule must
    // read too.
    it('accepts the deploy.resources.limits form of the app limits in the hosted file', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          replaceFirst(
            '    pids_limit: 256\n',
            '',
          )(
            text.replace(
              /    cpus: 1\.0\n    # Memory cap[\s\S]*?    mem_limit: 1536m\n/,
              '    deploy:\n      resources:\n        limits:\n          cpus: 1\n          memory: 1536m\n          pids: 100\n',
            ),
          ),
        ),
      );
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    });
  });

  // Every service of a production file sets no-new-privileges, a process limit and cap_drop
  // ALL, and every database service its shared memory size. The single-rule rows mutate the
  // hosted file, where the first occurrence of each app key is the app's.
  describe('the privilege, process and shared memory limits', () => {
    const NNP = '      - no-new-privileges:true\n';
    const PIDS = '    pids_limit: 256\n';
    const DROP = '    cap_drop:\n      - ALL\n';

    it.each(PROD_FILES)('fails when app, db and migrate lose every limit in %s', (file) => {
      const result = runGuard(
        fixture(file, (text) =>
          [
            replaceEvery('    shm_size: 128m\n', ''),
            replaceEvery(PIDS, ''),
            replaceEvery(`    security_opt:\n${NNP}`, ''),
            replaceEvery(DROP, ''),
          ].reduce((acc, mutate) => mutate(acc), text),
        ),
      );
      expectFailure(result, file, [
        'db has no shm_size of at least 128m',
        ...['app', 'db', 'migrate'].flatMap((name) => [
          `${name} does not set security_opt no-new-privileges:true`,
          `${name} has no process limit (pids_limit)`,
          `${name} does not drop all capabilities (cap_drop: [ALL])`,
        ]),
      ]);
    });

    const weaker: Array<[string, Mutation, string]> = [
      [
        'a db shm_size below 128m',
        replaceFirst('shm_size: 128m', 'shm_size: 127m'),
        'db has no shm_size of at least 128m',
      ],
      [
        'no-new-privileges:false',
        replaceFirst(NNP, '      - no-new-privileges:false\n'),
        'app does not set security_opt no-new-privileges:true',
      ],
      [
        'a later entry that turns no-new-privileges off again',
        replaceFirst(NNP, `${NNP}      - no-new-privileges:false\n`),
        'app does not set security_opt no-new-privileges:true',
      ],
      [
        'an unlimited pids_limit',
        replaceFirst(PIDS, '    pids_limit: -1\n'),
        'app has no process limit (pids_limit)',
      ],
      [
        'a pids_limit above 256',
        replaceFirst(PIDS, '    pids_limit: 257\n'),
        'app pids_limit of 257 is above 256',
      ],
      [
        'a cap_drop of one capability only',
        replaceFirst(DROP, '    cap_drop:\n      - NET_RAW\n'),
        'app does not drop all capabilities (cap_drop: [ALL])',
      ],
      [
        'an app that adds a database capability back',
        replaceFirst(DROP, `${DROP}    cap_add:\n      - CHOWN\n`),
        'app adds the capability CHOWN',
      ],
      [
        'a db that adds a further capability, a Docker default included',
        replaceFirst('      - CHOWN\n', '      - CHOWN\n      - FOWNER\n'),
        'db adds the capability FOWNER',
      ],
      [
        'a privileged app',
        replaceFirst(PIDS, `${PIDS}    privileged: true\n`),
        'app is privileged',
      ],
    ];

    it.each(weaker)('fails on %s in the hosted file', (_name, mutate, message) => {
      const result = runGuard(fixture(HOSTED, mutate));
      expectFailure(result, HOSTED, [message]);
      expect(result.stderr).toContain('compose isolation check failed (1)');
    });

    it.each(
      PROD_FILES.flatMap((file) =>
        ['CHOWN', 'DAC_OVERRIDE', 'SETGID', 'SETUID'].map((name) => [file, name] as const),
      ),
    )('fails in %s when db does not add back %s', (file, name) => {
      const result = runGuard(fixture(file, replaceFirst(`      - ${name}\n`, '')));
      expectFailure(result, file, [`db does not add back the capability ${name}`]);
      expect(result.stderr).toContain('compose isolation check failed (1)');
    });

    // The rules hold every service and every database service, not only the shipped names.
    it('fails on a second postgres service without any of these limits in the hosted file', () => {
      const result = runGuard(
        fixture(
          HOSTED,
          replaceFirst(
            '\nvolumes:\n',
            [
              '',
              '  pg-extra:',
              '    image: postgres:16-alpine',
              '    cpus: 1',
              '    mem_limit: 512m',
              '    logging: *default-logging',
              '    networks:',
              '      - db-internal',
              '',
              'volumes:',
              '',
            ].join('\n'),
          ),
        ),
      );
      expectFailure(result, HOSTED, [
        'pg-extra has no shm_size of at least 128m',
        'pg-extra does not set security_opt no-new-privileges:true',
        'pg-extra has no process limit (pids_limit)',
        'pg-extra does not drop all capabilities (cap_drop: [ALL])',
      ]);
      expect(result.stderr).toContain('compose isolation check failed (4)');
    });

    it('accepts the other spellings and stronger values in the hosted file', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          [
            // The first replacement changes the app's entry, so the second one finds db's.
            replaceFirst(NNP, '      - no-new-privileges\n'),
            replaceFirst(NNP, '      - no-new-privileges=true\n'),
            replaceFirst(PIDS, '    pids_limit: 100\n'),
            replaceFirst(DROP, '    cap_drop:\n      - all\n'),
            replaceFirst('      - CHOWN\n', '      - cap_chown\n'),
            replaceFirst('shm_size: 128m', 'shm_size: 256m'),
          ].reduce((acc, mutate) => mutate(acc), text),
        ),
      );
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    });
  });

  describe('the database isolation', () => {
    it('fails on a db on the edge network, off the internal network, and with unsafe ports', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          replaceFirst(
            '    # Only the private db network: not on traefik-public, no published port.\n    networks:\n      - db-internal\n',
            '    ports:\n      - "5432:5432"\n    networks:\n      - db-internal\n      - traefik-public\n',
          )(
            replaceFirst(
              '  db-internal:\n    internal: true',
              '  db-internal:\n    driver: bridge',
            )(text),
          ),
        ),
      );
      expectFailure(result, HOSTED, [
        'db is on the edge network traefik-public',
        'db is on the external network "traefik-public"',
        'db is on the network "traefik-public", which is not internal: true',
        'db is on the network "db-internal", which is not internal: true',
        'db publishes 5432->5432 on 0.0.0.0',
      ]);
    });

    it('fails on a db port without a loopback host IP, a network_mode and literal passwords', () => {
      const result = runGuard(
        fixture(PLAIN, (text) =>
          [
            replaceFirst(
              '      - "127.0.0.1:5432:5432"\n',
              '      - "5432:5432"\n      - "192.0.2.1:5433:5432"\n      - "[::1]:5434:5432"\n',
            ),
            replaceFirst('\n  db:\n', '\n  db:\n    network_mode: bridge\n'),
            replaceFirst(
              'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env (an existing database keeps its current password, depsight if you never changed it)}\n',
              'POSTGRES_PASSWORD: hunter2\n',
            ),
            replaceFirst(
              'postgresql://depsight:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env (an existing database keeps its current password, depsight if you never changed it)}@db',
              'postgresql://depsight:hunter2@db',
            ),
          ].reduce((acc, mutate) => mutate(acc), text),
        ),
      );
      expectFailure(result, PLAIN, [
        'db publishes 5432->5432 on 0.0.0.0',
        'db publishes 5433->5432 on 192.0.2.1',
        'db sets network_mode "bridge"',
        'db POSTGRES_PASSWORD does not come from ${POSTGRES_PASSWORD}',
        'app DATABASE_URL does not come from ${POSTGRES_PASSWORD}',
      ]);
      // The loopback spelling ::1 is accepted.
      expect(result.stderr).not.toContain('db publishes 5434->5432');
    });

    it('fails on a db on a network named host that is not declared external', () => {
      const result = runGuard(
        fixture(PLAIN, (text) =>
          replaceFirst(
            '      - "127.0.0.1:5432:5432"\n',
            '      - "127.0.0.1:5432:5432"\n    networks:\n      - default\n      - hostnet\n',
          )(
            replaceFirst(
              '\nvolumes:\n',
              '\nnetworks:\n  hostnet:\n    name: host\n\nvolumes:\n',
            )(text),
          ),
        ),
      );
      expectFailure(result, PLAIN, ['db is on the network "hostnet" named host (host networking)']);
      expect(result.stderr).not.toContain('external network');
    });

    it('fails on a db on an ipvlan network, while an explicit bridge driver passes', () => {
      const result = runGuard(
        fixture(PLAIN, (text) =>
          replaceFirst(
            '      - "127.0.0.1:5432:5432"\n',
            '      - "127.0.0.1:5432:5432"\n    networks:\n      - default\n      - lan\n',
          )(
            replaceFirst(
              '\nvolumes:\n',
              '\nnetworks:\n  default:\n    driver: bridge\n  lan:\n    driver: ipvlan\n    driver_opts:\n      parent: eth0\n\nvolumes:\n',
            )(text),
          ),
        ),
      );
      expectFailure(result, PLAIN, [
        'db is on the network "lan" with driver ipvlan, expected the bridge driver',
      ]);
      expect(result.stderr).not.toContain('"default" with driver');
    });

    it('fails on a hosted file whose fallback is not the live password', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          replaceFirst(
            'DATABASE_URL: postgresql://depsight:${POSTGRES_PASSWORD:-depsight}@db',
            'DATABASE_URL: postgresql://depsight:${POSTGRES_PASSWORD:-other}@db',
          )(
            replaceFirst(
              'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-depsight}',
              'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-other}',
            )(text),
          ),
        ),
      );
      expectFailure(result, HOSTED, [
        'db password with POSTGRES_PASSWORD unset is not "depsight"',
        'db password with POSTGRES_PASSWORD empty is not "depsight"',
        'migrate DATABASE_URL with POSTGRES_PASSWORD unset is not the live password',
        'migrate DATABASE_URL with POSTGRES_PASSWORD empty is not the live password',
      ]);
    });
  });

  describe('the Traefik routing', () => {
    it('fails on a routed multi-network service with no network label and off the edge network', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          replaceFirst(
            '      - "traefik.docker.network=traefik-public"\n',
            '',
          )(
            replaceFirst(
              '      - traefik-public\n      - db-internal\n',
              '      - default\n      - db-internal\n',
            )(text),
          ),
        ),
      );
      expectFailure(result, HOSTED, [
        'app is routed by Traefik on 2 networks and its traefik.docker.network label is missing, expected "traefik-public"',
        'app is routed by Traefik on 2 networks but is not on the external network traefik-public',
      ]);
    });

    it('fails on a network label that names another network, while the app stays on the edge network', () => {
      const result = runGuard(
        fixture(
          HOSTED,
          replaceFirst(
            'traefik.docker.network=traefik-public',
            'traefik.docker.network=db-internal',
          ),
        ),
      );
      expectFailure(result, HOSTED, [
        'app is routed by Traefik on 2 networks and its traefik.docker.network label is "db-internal", expected "traefik-public"',
      ]);
      expect(result.stderr).not.toContain('but is not on the external network');
    });
  });

  describe('the dev stack', () => {
    const DEV = 'docker-compose.dev.yml';

    it('fails on a dev project name equal to a production name', () => {
      const result = runGuard(
        fixture(DEV, replaceFirst('name: depsight-dev\n', 'name: depsight\n')),
      );
      expectFailure(result, DEV, [
        'project name is "depsight", expected "depsight-dev"',
        'project name "depsight" equals a production project name',
      ]);
    });

    it('fails on a dev volume that is also a production volume, with the project name intact', () => {
      const result = runGuard(
        fixture(
          DEV,
          replaceFirst(
            '  postgres_data:\n  next_cache:',
            '  postgres_data:\n    name: depsight_postgres_data\n  next_cache:',
          ),
        ),
      );
      expectFailure(result, DEV, ['volume "depsight_postgres_data" is also a production volume']);
      expect(result.stderr).not.toContain('project name');
    });

    it('fails on a dev db published on every interface or on a non-loopback address', () => {
      const result = runGuard(
        fixture(
          DEV,
          replaceFirst(
            '      - "127.0.0.1:5432:5432"\n',
            '      - "5432:5432"\n      - "0.0.0.0:5433:5432"\n      - "192.0.2.1:5434:5432"\n      - "[::1]:5435:5432"\n',
          ),
        ),
      );
      expectFailure(result, DEV, [
        'db publishes 5432->5432 on 0.0.0.0',
        'db publishes 5433->5432 on 0.0.0.0',
        'db publishes 5434->5432 on 192.0.2.1',
      ]);
      // The loopback spelling ::1 is accepted.
      expect(result.stderr).not.toContain('db publishes 5435->5432');
    });

    describe('the app port', () => {
      const APP_LOOPBACK = '      - "127.0.0.1:3000:3000"\n';
      const files = ['docker-compose.dev.yml', 'docker-compose.yml'];

      it.each(files)('passes on the shipped app port in %s, which is loopback only', (file) => {
        const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
        expect(text).toContain(APP_LOOPBACK);
        expect(runGuard(fixture(null)).status).toBe(0);
      });

      it.each(files)('fails on an app port with no host address or on 0.0.0.0 in %s', (file) => {
        const result = runGuard(
          fixture(
            file,
            replaceFirst(
              APP_LOOPBACK,
              '      - "3000:3000"\n      - "0.0.0.0:3001:3000"\n      - "192.0.2.1:3002:3000"\n',
            ),
          ),
        );
        expectFailure(result, file, [
          'app publishes 3000->3000 on 0.0.0.0',
          'app publishes 3001->3000 on 0.0.0.0',
          'app publishes 3002->3000 on 192.0.2.1',
        ]);
      });

      it.each(files)('accepts 127.0.0.1 and [::1] for the app port in %s', (file) => {
        const result = runGuard(
          fixture(file, replaceFirst(APP_LOOPBACK, `${APP_LOOPBACK}      - "[::1]:3001:3000"\n`)),
        );
        expect(result.stderr).not.toContain('app publishes');
        expect(result.status).toBe(0);
      });

      it.each(files)('fails on network_mode host for the app in %s', (file) => {
        const result = runGuard(
          fixture(
            file,
            replaceFirst('    environment:\n', '    network_mode: host\n    environment:\n'),
          ),
        );
        expectFailure(result, file, ['app sets network_mode "host"']);
      });

      it.each(files)('fails on an app network_mode from interpolation in %s', (file) => {
        const result = runGuard(
          fixture(
            file,
            replaceFirst(
              '    environment:\n',
              '    network_mode: ${APP_NET:-bridge}\n    environment:\n',
            ),
          ),
        );
        expectFailure(result, file, ['app sets network_mode through variable interpolation']);
      });

      it.each(files)('fails on an app port address from interpolation in %s', (file) => {
        const result = runGuard(
          fixture(file, replaceFirst(APP_LOOPBACK, '      - "${APP_BIND:-127.0.0.1}:3000:3000"\n')),
        );
        expectFailure(result, file, ['app sets ports through variable interpolation']);
      });

      it('fails on a published port of the hosted file, which publishes none', () => {
        const result = runGuard(
          fixture(
            'docker-compose.traefik.yml',
            replaceFirst(
              '\nvolumes:\n',
              '  extra:\n    image: busybox\n    ports:\n      - "8080:8080"\n\nvolumes:\n',
            ),
          ),
        );
        expectFailure(result, 'docker-compose.traefik.yml', [
          'extra publishes 8080->8080 on 0.0.0.0',
        ]);
      });
    });

    it('fails on a dev db with network_mode host, which publishes nothing the port check can see', () => {
      const result = runGuard(
        fixture(
          DEV,
          replaceFirst(
            '    ports:\n      # Loopback only: the dev credentials (dev/dev) must not be reachable from the network.\n      - "127.0.0.1:5432:5432"\n',
            '    network_mode: host\n',
          ),
        ),
      );
      expectFailure(result, DEV, ['db sets network_mode "host"']);
    });

    it('fails on a dev db that shares the app network stack while the app publishes 5432', () => {
      const result = runGuard(
        fixtureMany([
          [
            DEV,
            replaceFirst(
              '    ports:\n      # Loopback only: the dev credentials (dev/dev) must not be reachable from the network.\n      - "127.0.0.1:5432:5432"\n',
              '    network_mode: "service:app"\n',
            ),
          ],
          [
            DEV,
            // The app publishes 5432 and drops its wait on db: compose rejects the cycle
            // that network_mode "service:app" would otherwise make with depends_on.
            (text) =>
              text
                .replace('      - "3000:3000"\n', '      - "3000:3000"\n      - "5432:5432"\n')
                .replace('    depends_on:\n      db:\n        condition: service_healthy\n', ''),
          ],
        ]),
      );
      expectFailure(result, DEV, ['db sets network_mode "service:app"']);
    });

    // The dev db goes through the same exposure rules as the production files' db. A
    // network named host is host networking whether or not it is declared external.
    const DEV_PORTS =
      '    ports:\n      # Loopback only: the dev credentials (dev/dev) must not be reachable from the network.\n      - "127.0.0.1:5432:5432"\n';
    const devNetworks = (block: string): Mutation =>
      replaceFirst('volumes:\n  postgres_data:', `networks:\n${block}\nvolumes:\n  postgres_data:`);

    it('fails on a dev db on an external network named host', () => {
      const result = runGuard(
        fixture(DEV, (text) =>
          devNetworks('  hostnet:\n    external: true\n    name: host\n')(
            replaceFirst(DEV_PORTS, '    networks:\n      - hostnet\n')(text),
          ),
        ),
      );
      expectFailure(result, DEV, [
        'db is on the external network "hostnet"',
        'db is on the network "hostnet" named host (host networking)',
      ]);
      // An external network is rejected as such, not also as an unscoped name.
      expect(result.stderr).not.toContain('project-scoped');
    });

    it('fails on a dev file whose default network is declared external with the name host', () => {
      const result = runGuard(
        fixture(DEV, (text) =>
          devNetworks('  default:\n    external: true\n    name: host\n')(
            replaceFirst(DEV_PORTS, '')(text),
          ),
        ),
      );
      expectFailure(result, DEV, [
        'db is on the external network "default"',
        'db is on the network "default" named host (host networking)',
      ]);
    });

    it('fails on a dev db on a network named host that is not declared external', () => {
      const result = runGuard(
        fixture(DEV, (text) =>
          devNetworks('  hostnet:\n    name: host\n')(
            replaceFirst(DEV_PORTS, '    networks:\n      - hostnet\n')(text),
          ),
        ),
      );
      expectFailure(result, DEV, ['db is on the network "hostnet" named host (host networking)']);
      expect(result.stderr).not.toContain('external network');
    });

    it('fails on a dev db on the edge network, declared without external', () => {
      const result = runGuard(
        fixture(DEV, (text) =>
          devNetworks('  edge:\n    name: traefik-public\n')(
            replaceFirst(
              DEV_PORTS,
              `${DEV_PORTS}    networks:\n      - default\n      - edge\n`,
            )(text),
          ),
        ),
      );
      expectFailure(result, DEV, ['db is on the edge network traefik-public']);
      expect(result.stderr).not.toContain('external network');
    });

    it('fails on a dev db on a macvlan network, which needs no published port', () => {
      const result = runGuard(
        fixture(DEV, (text) =>
          devNetworks('  lan:\n    driver: macvlan\n    driver_opts:\n      parent: eth0\n')(
            replaceFirst(DEV_PORTS, '    networks:\n      - lan\n')(text),
          ),
        ),
      );
      expectFailure(result, DEV, [
        'db is on the network "lan" with driver macvlan, expected the bridge driver',
      ]);
      expect(result.stderr).not.toContain('external network');
    });

    it('fails on a dev file without a db service', () => {
      const result = runGuard(
        fixture(DEV, (text) =>
          text
            .replace(/\n  db:\n[\s\S]*?\n(?=volumes:)/, '\n')
            .replace('    depends_on:\n      db:\n        condition: service_healthy\n', ''),
        ),
      );
      expectFailure(result, DEV, ['needs a db service']);
    });

    it('fails on a .relay.yml that names the edge network or holds credentials, and on an unpinned Makefile use', () => {
      const result = runGuard(
        fixtureMany([
          [
            '.relay.yml',
            replaceFirst(
              'rollback: true',
              'rollback: true\nnetwork: traefik-public\nenv: postgresql://depsight:hunter2@db:5432/depsight',
            ),
          ],
          [
            'Makefile',
            replaceFirst(
              'DC_DEV = docker compose -p depsight-dev -f',
              'DC_DEV = docker compose -f',
            ),
          ],
        ]),
      );
      expectFailure(result, '.relay.yml', [
        'mentions the edge network traefik-public',
        'holds a database URL with inline credentials',
      ]);
      expectFailure(result, 'Makefile', [
        'line 9 uses docker-compose.dev.yml without -p depsight-dev',
      ]);
    });
  });

  // Ways around the db rules that stay inside the compose file: network options that remove
  // Docker's direct-routing protection, a network name that joins another stack's network,
  // database services other than the one named db, services in the db's network stack and
  // values that a variable can change. Each rule has its own fixture, and every fixture
  // breaks one rule only (the loopback publish of the shipped files stays where it is).
  describe('the routes around the db isolation', () => {
    const DEV_FILE = 'docker-compose.dev.yml';
    const PLAIN_FILE = 'docker-compose.yml';
    const HOSTED_FILE = 'docker-compose.traefik.yml';
    const DEV_PORTS =
      '    ports:\n      # Loopback only: the dev credentials (dev/dev) must not be reachable from the network.\n      - "127.0.0.1:5432:5432"\n';
    const GATEWAY_V4 = 'com.docker.network.bridge.gateway_mode_ipv4';
    // Appends top-level networks to a file that has none (dev) or to its volumes block.
    const withNetworks = (block: string): Mutation =>
      replaceFirst('\nvolumes:\n', `\nnetworks:\n${block}\nvolumes:\n`);
    // Adds services before the top-level volumes block.
    const withServices = (block: string): Mutation =>
      replaceFirst('\nvolumes:\n', `${block}\nvolumes:\n`);

    describe('network driver_opts', () => {
      it('fails on gateway_mode_ipv4 routed on the dev default network, with the loopback publish', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            withNetworks(`  default:\n    driver_opts:\n      ${GATEWAY_V4}: routed\n`),
          ),
        );
        expectFailure(result, DEV_FILE, [
          `db is on network "default" that sets driver_opts "${GATEWAY_V4}"`,
        ]);
        // Nothing else is wrong with the file: only the option is reported.
        expect(result.stderr).not.toContain('publishes');
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it('fails on gateway_mode_ipv4 nat-unprotected in the plain file, with no published port', () => {
        const result = runGuard(
          fixture(PLAIN_FILE, (text) =>
            withNetworks(
              `  default:\n    driver: bridge\n    driver_opts:\n      ${GATEWAY_V4}: nat-unprotected\n`,
            )(
              text.replace(
                /    ports:\n      # Loopback only: the schema-apply[^\n]*\n[^\n]*\n[^\n]*\n/,
                '',
              ),
            ),
          ),
        );
        expectFailure(result, PLAIN_FILE, [
          `db is on network "default" that sets driver_opts "${GATEWAY_V4}"`,
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it('fails on trusted_host_interfaces and gateway_mode_ipv6 on the hosted internal network', () => {
        const result = runGuard(
          fixture(
            HOSTED_FILE,
            replaceFirst(
              '  db-internal:\n    internal: true',
              '  db-internal:\n    internal: true\n    driver_opts:\n      com.docker.network.bridge.trusted_host_interfaces: eth0\n      com.docker.network.bridge.gateway_mode_ipv6: routed',
            ),
          ),
        );
        expectFailure(result, HOSTED_FILE, [
          'db is on network "db-internal" that sets driver_opts "com.docker.network.bridge.trusted_host_interfaces"',
          'db is on network "db-internal" that sets driver_opts "com.docker.network.bridge.gateway_mode_ipv6"',
        ]);
      });

      it("fails on driver_opts in the db's own attachment to a network", () => {
        const result = runGuard(
          fixture(
            HOSTED_FILE,
            replaceFirst(
              '    # Only the private db network: not on traefik-public, no published port.\n    networks:\n      - db-internal\n',
              '    networks:\n      db-internal:\n        driver_opts:\n          com.docker.network.endpoint.example: x\n',
            ),
          ),
        );
        expectFailure(result, HOSTED_FILE, [
          `db is on db's attachment to network "db-internal" that sets driver_opts "com.docker.network.endpoint.example"`,
        ]);
      });
    });

    describe('the network name', () => {
      it('fails on a dev network named after the production stack network', () => {
        const result = runGuard(
          fixture(DEV_FILE, withNetworks('  default:\n    name: depsight_db-internal\n')),
        );
        expectFailure(result, DEV_FILE, [
          'db is on the network "default" named "depsight_db-internal", expected the project-scoped name "<project>_default"',
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      // A literal name equal to this file's own <project>_<key> follows no -p and no
      // COMPOSE_PROJECT_NAME: a second stack of the file would join the first one's network.
      it('fails on a dev network whose literal name equals its own project-scoped name', () => {
        const result = runGuard(
          fixture(DEV_FILE, withNetworks('  default:\n    name: depsight-dev_default\n')),
        );
        expectFailure(result, DEV_FILE, [
          'db is on the network "default" named "depsight-dev_default", expected the project-scoped name "<project>_default"',
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it('fails on a hosted db network whose literal name equals its own project-scoped name', () => {
        const result = runGuard(
          fixture(
            HOSTED_FILE,
            replaceFirst(
              '  db-internal:\n    internal: true',
              '  db-internal:\n    internal: true\n    name: depsight_db-internal',
            ),
          ),
        );
        expectFailure(result, HOSTED_FILE, [
          'db is on the network "db-internal" named "depsight_db-internal", expected the project-scoped name "<project>_db-internal"',
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      // A `$$` is a literal dollar sign in compose: a name that holds one is a literal
      // name (reported by the name rule), not a variable reference.
      // The sentinel project name is no name to hide behind: a literal name equal to it
      // passes the -p test and must fail the test against the file's own project name.
      it('fails on a dev network named after the sentinel project of the check', () => {
        const result = runGuard(
          fixture(DEV_FILE, withNetworks('  default:\n    name: guard-sentinel-project_default\n')),
        );
        expectFailure(result, DEV_FILE, [
          'db is on the network "default" named "guard-sentinel-project_default", expected the project-scoped name "<project>_default"',
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it('fails on a hosted db network named after the sentinel project of the check', () => {
        const result = runGuard(
          fixture(
            HOSTED_FILE,
            replaceFirst(
              '  db-internal:\n    internal: true',
              '  db-internal:\n    internal: true\n    name: guard-sentinel-project_db-internal',
            ),
          ),
        );
        expectFailure(result, HOSTED_FILE, [
          'db is on the network "db-internal" named "guard-sentinel-project_db-internal", expected the project-scoped name "<project>_db-internal"',
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it('reads $$ in a network name as a literal dollar sign, not as interpolation', () => {
        const result = runGuard(
          fixture(DEV_FILE, withNetworks('  default:\n    name: depsight-dev_$$default\n')),
        );
        expectFailure(result, DEV_FILE, [
          'db is on the network "default" named "depsight-dev_$$default"',
        ]);
        expect(result.stderr).toContain('expected the project-scoped name "<project>_default"');
        expect(result.stderr).not.toContain('variable interpolation');
      });

      it('fails on a hosted db network that sets a name other than <project>_<key>', () => {
        const result = runGuard(
          fixture(
            HOSTED_FILE,
            replaceFirst(
              '  db-internal:\n    internal: true',
              '  db-internal:\n    internal: true\n    name: shared-db',
            ),
          ),
        );
        expectFailure(result, HOSTED_FILE, [
          'db is on the network "db-internal" named "shared-db", expected the project-scoped name "<project>_db-internal"',
        ]);
      });
    });

    describe('database services other than db', () => {
      // One dev fixture with a service per image spelling. Every service sets
      // network_mode bridge, which the db rules reject, so a service that is not taken for a
      // database shows as a missing message; the busybox control must stay unreported.
      it('holds every postgres image spelling to the db rules, and leaves other images alone', () => {
        const digest = 'a'.repeat(64);
        const images = [
          'postgres',
          'postgres:16-alpine',
          'docker.io/library/postgres:16',
          `ghcr.io/acme/postgres@sha256:${digest}`,
          'registry.example:5000/team/postgres:16@sha256:' + digest,
          'bitnami/postgresql:16',
        ];
        const services = images
          .map((image, index) => `  pg${index}:\n    image: ${image}\n    network_mode: bridge\n`)
          .join('');
        const control = '  control:\n    image: busybox\n    network_mode: bridge\n';
        const result = runGuard(fixture(DEV_FILE, withServices(`\n${services}${control}`)));
        expectFailure(
          result,
          DEV_FILE,
          images.map((_, index) => `pg${index} sets network_mode "bridge"`),
        );
        expect(result.stderr).not.toContain('control');
      });

      it('holds a service that publishes or exposes container port 5432 to the db rules', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            withServices(
              [
                '',
                '  published:',
                '    image: busybox',
                '    network_mode: bridge',
                '    ports:',
                '      - "127.0.0.1:6000:5432"',
                '  exposed:',
                '    image: busybox',
                '    network_mode: bridge',
                '    expose:',
                '      - "5432"',
                '  exposed-range:',
                '    image: busybox',
                '    network_mode: bridge',
                '    expose:',
                '      - "5400-5500/tcp"',
                '  elsewhere:',
                '    image: busybox',
                '    network_mode: bridge',
                '    expose:',
                '      - "5000-5431"',
                '    ports:',
                '      - "127.0.0.1:7000:5433"',
                '',
              ].join('\n'),
            ),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'published sets network_mode "bridge"',
          'exposed sets network_mode "bridge"',
          'exposed-range sets network_mode "bridge"',
        ]);
        expect(result.stderr).not.toContain('elsewhere');
      });

      it('applies the port, network and driver rules to such a service too', () => {
        const result = runGuard(
          fixture(DEV_FILE, (text) =>
            withNetworks('  lan:\n    driver: macvlan\n')(
              withServices(
                [
                  '',
                  '  pg-extra:',
                  '    image: postgres:16-alpine',
                  '    ports:',
                  '      - "5433:5432"',
                  '    networks:',
                  '      - lan',
                  '',
                ].join('\n'),
              )(text),
            ),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'pg-extra publishes 5433->5432 on 0.0.0.0',
          'pg-extra is on the network "lan" with driver macvlan, expected the bridge driver',
        ]);
        // The db service itself is not blamed for it.
        expect(result.stderr).not.toContain('db publishes');
      });
    });

    describe('services in the network stack of a database service', () => {
      it('holds published ports of a service sharing the db stack to the loopback rule, at any depth', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            withServices(
              [
                '',
                '  side:',
                '    image: busybox',
                '    network_mode: "service:db"',
                '    ports:',
                '      - "8080:8080"',
                '  a-deep:',
                '    image: busybox',
                '    network_mode: "service:side"',
                '    ports:',
                '      - "192.0.2.2:8085:8085"',
                '  side-deep:',
                '    image: busybox',
                '    network_mode: "service:side"',
                '    ports:',
                '      - "192.0.2.1:8081:8081"',
                '  side-loopback:',
                '    image: busybox',
                '    network_mode: "service:db"',
                '    ports:',
                '      - "127.0.0.1:8082:8082"',
                '  joined:',
                '    image: busybox',
                '    network_mode: "container:some-database"',
                '    ports:',
                '      - "8083:8083"',
                '  unrelated:',
                '    image: busybox',
                '    ports:',
                '      - "8084:8084"',
                '',
              ].join('\n'),
            ),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'side (in the network stack of service:db) publishes 8080->8080 on 0.0.0.0',
          'side-deep (in the network stack of service:side) publishes 8081->8081 on 192.0.2.1',
          // Sorts before the service it joins, so a single pass over the services misses it.
          'a-deep (in the network stack of service:side) publishes 8085->8085 on 192.0.2.2',
          'joined (in the network stack of container:some-database) publishes 8083->8083 on 0.0.0.0',
        ]);
        expect(result.stderr).not.toContain('side-loopback');
        // Not in the db's network stack, but still held to the loopback rule as an
        // ordinary service.
        expectFailure(result, DEV_FILE, ['unrelated publishes 8084->8084 on 0.0.0.0']);
        expect(result.stderr).not.toContain('unrelated (in the network stack');
        // A sharer is reported once, by the sharer rule, not a second time by the
        // every-service rule.
        expect(result.stderr).not.toContain('joined publishes');
        expect(result.stderr).not.toContain('side publishes');
      });
    });

    describe('values a variable can change', () => {
      it('fails on a sharer port address or network_mode target from interpolation', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            withServices(
              [
                '',
                '  side-port:',
                '    image: busybox',
                '    network_mode: "service:db"',
                '    ports:',
                '      - "${SIDE_BIND:-127.0.0.1}:8080:8080"',
                '  side-mode:',
                '    image: busybox',
                '    network_mode: "service:${SIDE_TARGET:-db}"',
                '',
              ].join('\n'),
            ),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'side-port sets ports through variable interpolation',
          'side-mode sets network_mode through variable interpolation',
        ]);
      });

      it("fails on a db's network_mode, networks list or expose list from interpolation", () => {
        const result = runGuard(
          fixture(DEV_FILE, (text) =>
            replaceFirst(
              DEV_PORTS,
              `${DEV_PORTS}    network_mode: "\${DEV_NM:-}"\n    expose:\n      - "\${DEV_EXPOSE:-5432}"\n    networks:\n      - "\${DEV_NET:-default}"\n`,
            )(text),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'db sets network_mode through variable interpolation',
          'db sets expose through variable interpolation',
          'db sets networks through variable interpolation',
        ]);
      });

      it('fails on a db port address that comes from interpolation, though the default is loopback', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            replaceFirst('"127.0.0.1:5432:5432"', '"${DEV_DB_BIND:-127.0.0.1}:5432:5432"'),
          ),
        );
        expectFailure(result, DEV_FILE, ['db sets ports through variable interpolation']);
        // The resolved port is on loopback: only the interpolation rule can fail this file.
        expect(result.stderr).not.toContain('publishes');
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it('fails on the same in the plain file with the $VAR spelling', () => {
        const result = runGuard(
          fixture(PLAIN_FILE, replaceFirst('"127.0.0.1:5432:5432"', '"$DB_BIND:5432:5432"')),
        );
        expectFailure(result, PLAIN_FILE, ['db sets ports through variable interpolation']);
      });

      it('fails on a db network name or option from interpolation, though the default is scoped', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            withNetworks('  default:\n    name: ${DEV_DB_NET:-depsight-dev_default}\n'),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'network "default" sets name through variable interpolation',
        ]);
      });

      it('fails on a network driver or external flag from interpolation', () => {
        const result = runGuard(
          fixture(
            DEV_FILE,
            withNetworks(
              '  default:\n    driver: ${DEV_DRIVER:-bridge}\n    external: ${DEV_EXTERNAL:-false}\n',
            ),
          ),
        );
        expectFailure(result, DEV_FILE, [
          'network "default" sets driver through variable interpolation',
          'network "default" sets external through variable interpolation',
        ]);
      });

      it('fails on an internal flag from interpolation on the hosted db network', () => {
        const result = runGuard(
          fixture(
            HOSTED_FILE,
            replaceFirst(
              '  db-internal:\n    internal: true',
              '  db-internal:\n    internal: ${DB_INTERNAL:-true}',
            ),
          ),
        );
        expectFailure(result, HOSTED_FILE, [
          'network "db-internal" sets internal through variable interpolation',
        ]);
      });
    });

    // A docker compose command without -f (typed by hand or written in a script; the make
    // prod and make prod-down targets pin -f docker-compose.yml) prefers a compose.yaml over
    // docker-compose.yml and merges an override file over it, and the guard reads neither.
    describe('compose files that a docker compose command without -f prefers or merges', () => {
      const IMPLICIT = [
        'compose.yaml',
        'compose.yml',
        'docker-compose.yaml',
        'compose.override.yaml',
        'compose.override.yml',
        'docker-compose.override.yaml',
        'docker-compose.override.yml',
      ];

      it.each(IMPLICIT)('fails on %s in the repo root and names it', (name) => {
        const dir = fixture(null);
        fs.writeFileSync(path.join(dir, name), 'services: {}\n');
        const result = runGuard(dir);
        expectFailure(result, name, [
          'exists in the repo root: docker compose without -f (a command typed by hand or written in a script; the make prod and make prod-down targets pin -f docker-compose.yml) prefers or merges it, and this check never reads it',
        ]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });
    });

    describe('implicit compose files that a plain existence test misses', () => {
      const message =
        'exists in the repo root: docker compose without -f (a command typed by hand or written in a script; the make prod and make prod-down targets pin -f docker-compose.yml) prefers or merges it, and this check never reads it';

      it('fails on a dangling symlink named like an override file', () => {
        const dir = fixture(null);
        fs.symlinkSync(
          '../deploy-only/override.yml',
          path.join(dir, 'docker-compose.override.yml'),
        );
        const result = runGuard(dir);
        expectFailure(result, 'docker-compose.override.yml', [message]);
        expect(result.stderr).toContain('compose isolation check failed (1)');
      });

      it.each(['Docker-Compose.Override.yml', 'COMPOSE.YAML'])(
        'fails on the case variant %s and names it as found',
        (name) => {
          const dir = fixture(null);
          fs.writeFileSync(path.join(dir, name), 'services: {}\n');
          const result = runGuard(dir);
          expectFailure(result, name, [message]);
          expect(result.stderr).toContain('compose isolation check failed (1)');
        },
      );
    });

    describe("the caller's environment", () => {
      it('ignores an exported DATABASE_URL that would turn a null app DATABASE_URL into a value', () => {
        const fixtureDir = fixture(PLAIN_FILE, (text) =>
          text.replace(/      - DATABASE_URL=postgresql[^\n]*\n/, '      - DATABASE_URL\n'),
        );
        const result = runGuard(fixtureDir, {
          DATABASE_URL: 'postgresql://depsight:sentinel-pw-0f3a@db:5432/depsight',
        });
        expectFailure(result, PLAIN_FILE, ['app sets no DATABASE_URL']);
      });

      it('ignores an exported variable a compose file interpolates', () => {
        const fixtureDir = fixture(
          PLAIN_FILE,
          replaceFirst('name: depsight\n', 'name: ${DEPSIGHT_GUARD_TEST_PROJECT:-wrong}\n'),
        );
        const result = runGuard(fixtureDir, { DEPSIGHT_GUARD_TEST_PROJECT: 'depsight' });
        expectFailure(result, PLAIN_FILE, ['project name is "wrong", expected "depsight"']);
      });

      it('ignores an exported POSTGRES_PASSWORD and COMPOSE_PROJECT_NAME', () => {
        const result = runGuard(fixture(null), {
          POSTGRES_PASSWORD: 'caller-pw',
          COMPOSE_PROJECT_NAME: 'other',
        });
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
      });
    });
  });

  describe('a production file without a migrate service', () => {
    it.each([PLAIN, HOSTED])('is reported for %s', (file) => {
      const result = runGuard(
        fixture(file, (text) => text.replace(/^  migrate:\n(?:(?: {4}.*)?\n)+/m, '')),
      );
      expectFailure(result, file, ['needs a migrate service']);
    });
  });

  // A list-form `- DATABASE_URL` (or a map-form `DATABASE_URL:`) whose shell variable is
  // unset resolves to null. That is "sets no DATABASE_URL", not a crash and not a URL.
  describe('a null DATABASE_URL', () => {
    it('is reported as unset for the app and migrate in docker-compose.yml', () => {
      const result = runGuard(
        fixture(PLAIN, (text) =>
          text
            .replace(/      - DATABASE_URL=postgresql[^\n]*\n/, '      - DATABASE_URL\n')
            .replace(/      DATABASE_URL: postgresql[^\n]*\n/, '      DATABASE_URL:\n'),
        ),
      );
      expectFailure(result, PLAIN, ['app sets no DATABASE_URL', 'migrate sets no DATABASE_URL']);
      // No other message about a password: the null service is skipped by the password check.
      expect(result.stderr).not.toContain('DATABASE_URL does not come from');
    });

    it('is reported as unset for the app and migrate in the hosted file', () => {
      const result = runGuard(
        fixture(HOSTED, (text) =>
          replaceFirst(
            '      DATABASE_URL: postgresql://depsight:${POSTGRES_PASSWORD:-depsight}@db:5432/depsight\n',
            '      DATABASE_URL:\n',
          )(text.replace(/      - DATABASE_URL=postgresql[^\n]*\n/, '      - DATABASE_URL\n')),
        ),
      );
      expectFailure(result, HOSTED, ['app sets no DATABASE_URL', 'migrate sets no DATABASE_URL']);
      expect(result.stderr).not.toContain('with POSTGRES_PASSWORD');
      expect(result.stderr).not.toContain('DATABASE_URL does not come from');
    });
  });
});

// Two rules judge a directory entry or a network key rather than a resolved document, so the
// guard exports them (isImplicitComposeName and networkKeyProblem) and these cases call the two
// functions directly: they pin both verdicts on any machine, with or without the docker CLI,
// and the guard's own run (above and below) calls the same two functions.
const { isImplicitComposeName, networkKeyProblem } =
  await import('../../scripts/check-compose-isolation.mjs');

// A name with a lookalike letter is written through escapes so this file holds no such byte:
// U+017F is the Latin small long s, U+212A the Kelvin sign (which stands for the k it
// replaces), U+0131 the dotless i, U+0130 the capital I with a dot above, U+0435 the Cyrillic ie.
const LONG_S = '\u017F';
const KELVIN = '\u212A';
const DOTLESS_I = '\u0131';
const DOTTED_CAPITAL_I = '\u0130';
const CYRILLIC_IE = '\u0435';
const PROD_PLAIN = 'docker-compose.yml';
const IMPLICIT_MESSAGE =
  'exists in the repo root: docker compose without -f (a command typed by hand or written in a ' +
  'script; the make prod and make prod-down targets pin -f docker-compose.yml) prefers or merges ' +
  'it, and this check never reads it';

describe('the implicit compose file name fold', () => {
  const spellings: Array<[string, boolean]> = [
    ['docker-compose.override.yml', true],
    ['Docker-Compose.Override.yml', true],
    ['COMPOSE.YAML', true],
    [`docker-compo${LONG_S}e.override.yml`, true],
    [`compo${LONG_S}e.yaml`, true],
    [`doc${KELVIN}er-compose.override.yml`, true],
    [`docker-compose.overr${DOTLESS_I}de.yml`, true],
    [`docker-compose.overr${DOTTED_CAPITAL_I}de.yml`, false],
    ['docker-compose.override.yml.orig', false],
    [`docker-compos${CYRILLIC_IE}.override.yml`, false],
  ];

  for (const [name, expected] of spellings) {
    const lookalikes = [...name]
      .filter((c) => (c.codePointAt(0) as number) > 127)
      .map((c) => `U+${(c.codePointAt(0) as number).toString(16).toUpperCase()}`)
      .join(' and ');
    it(`judges ${name} (${lookalikes || 'plain ASCII'}) ${
      expected ? 'as an implicit compose file name' : 'as no implicit compose file name'
    }`, () => {
      expect(isImplicitComposeName(name)).toBe(expected);
    });
  }

  it('folds a long-s name by uppercasing first, because toLowerCase alone leaves it alone', () => {
    const longS = `docker-compo${LONG_S}e.override.yml`;
    expect(longS.toLowerCase()).not.toBe('docker-compose.override.yml');
    expect(longS.toUpperCase().toLowerCase()).toBe('docker-compose.override.yml');
    expect(isImplicitComposeName(longS)).toBe(true);
  });

  it('keeps every verdict the plain lower-case comparison already gave', () => {
    // The Kelvin sign and the plain case variants were refused before the fold; the fold must
    // not lose them, and it must not add the spelling of the capital I with a dot above.
    expect(isImplicitComposeName(`doc${KELVIN}er-compose.override.yml`)).toBe(
      isImplicitComposeName('docker-compose.override.yml'),
    );
    expect(isImplicitComposeName('COMPOSE.YAML')).toBe(isImplicitComposeName('compose.yaml'));
    expect(isImplicitComposeName(`docker-compose.overr${DOTTED_CAPITAL_I}de.yml`)).toBe(false);
  });

  it('refuses all seven implicit names, so the fold cannot narrow the set it compares against', () => {
    for (const name of [
      'compose.yaml',
      'compose.yml',
      'docker-compose.yaml',
      'compose.override.yaml',
      'compose.override.yml',
      'docker-compose.override.yaml',
      'docker-compose.override.yml',
    ]) {
      expect(isImplicitComposeName(name)).toBe(true);
    }
  });
});

describe('the database network key rule', () => {
  const keys: Array<[string, boolean, string]> = [
    ['default', false, 'a key the shipped files use'],
    ['db-internal', false, 'a shipped key, hyphen not underscore'],
    ['traefik-public', false, 'a shipped key, hyphen not underscore'],
    ['x_default', true, 'an underscore in the middle'],
    ['db_internal', true, 'the underscore spelling of a shipped key'],
    ['_default', true, 'a leading underscore'],
    ['default_', true, 'a trailing underscore'],
    ['a_b_c', true, 'two underscores'],
    ['_', true, 'only an underscore'],
    ['', false, 'an empty key: no underscore that could move into a project name'],
  ];

  for (const [key, expected, why] of keys) {
    it(`judges the key "${key}" (${why}) ${expected ? 'as a problem' : 'as no problem'}`, () => {
      expect(networkKeyProblem(key) !== null).toBe(expected);
    });
  }

  it('names the key, the underscore and the collision it can cause', () => {
    const problem = networkKeyProblem('x_default') as string;
    expect(problem).toContain('is on the network "x_default"');
    expect(problem).toContain('holds "_"');
    // The collision from both sides: this file's key under this project, and the key's tail
    // under a project whose name swallowed the head together with the underscore.
    expect(problem).toContain('key "x_default" under project "<project>"');
    expect(problem).toContain('"<project>_x_default"');
    expect(problem).toContain('key "default" under a project named "<project>_x"');
  });

  it('splits the collision at the first underscore of the key', () => {
    expect(networkKeyProblem('db_internal')).toContain(
      'key "internal" under a project named "<project>_db"',
    );
    expect(networkKeyProblem('a_b_c')).toContain('key "b_c" under a project named "<project>_a"');
  });

  it('says nothing about a key that cannot collide', () => {
    for (const key of ['default', 'db-internal', 'traefik-public']) {
      expect(networkKeyProblem(key)).toBeNull();
    }
  });
});

describeIfCompose('the folded implicit names and the underscore network keys, on the guard', () => {
  // Put `key` in the file's top-level networks and attach `service` to it next to `default`.
  const onNetworkKey =
    (service: 'db' | 'app', key: string): Mutation =>
    (text) => {
      const anchor =
        service === 'db'
          ? '    mem_limit: 512m\n    logging: *default-logging\n'
          : '    mem_limit: 1536m\n    logging: *default-logging\n';
      return replaceFirst(
        anchor,
        `${anchor}    networks:\n      - default\n      - ${key}\n`,
      )(
        replaceFirst(
          '\nvolumes:\n  postgres_data:\n',
          `\nnetworks:\n  ${key}:\n\nvolumes:\n  postgres_data:\n`,
        )(text),
      );
    };

  it.each([
    `docker-compo${LONG_S}e.override.yml`,
    `compo${LONG_S}e.yaml`,
    `doc${KELVIN}er-compose.override.yml`,
    `docker-compose.overr${DOTLESS_I}de.yml`,
  ])('fails on %s in the repo root and names it as found', (name) => {
    const dir = fixture(null);
    fs.writeFileSync(path.join(dir, name), 'services: {}\n');
    const result = runGuard(dir);
    expect(result.stderr).toContain(`${name}: ${IMPLICIT_MESSAGE}`);
    expect(result.stderr).toContain('compose isolation check failed (1)');
    expect(result.status).toBe(1);
  });

  it('passes on the capital I with a dot above, which APFS keeps distinct (measured)', () => {
    const dir = fixture(null);
    fs.writeFileSync(
      path.join(dir, `docker-compose.overr${DOTTED_CAPITAL_I}de.yml`),
      'services: {}\n',
    );
    const result = runGuard(dir);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('fails on a database service on the network key x_default with the new message', () => {
    const result = runGuard(fixture(PROD_PLAIN, onNetworkKey('db', 'x_default')));
    expect(result.stderr).toContain(
      `${PROD_PLAIN}: db is on the network "x_default", whose key holds "_"`,
    );
    expect(result.stderr).toContain('key "default" under a project named "<project>_x"');
    expect(result.stderr).toContain('compose isolation check failed (1)');
    expect(result.status).toBe(1);
  });

  it('fails on a database service on the network key db_internal', () => {
    const result = runGuard(fixture(PROD_PLAIN, onNetworkKey('db', 'db_internal')));
    expect(result.stderr).toContain(
      `${PROD_PLAIN}: db is on the network "db_internal", whose key holds "_"`,
    );
    expect(result.stderr).toContain('key "internal" under a project named "<project>_db"');
    expect(result.stderr).toContain('compose isolation check failed (1)');
    expect(result.status).toBe(1);
  });

  // The rule lives in the database-service network loop, so it never reads a key of a service
  // the every-database-service rule above does not recognise: this fixture keeps the app on a
  // key with an underscore and the check passes with exactly the shipped verdict.
  it('does not reach the network key of a service that is not a database service', () => {
    const result = runGuard(fixture(PROD_PLAIN, onNetworkKey('app', 'app_internal')));
    expect(result.stderr).not.toContain('whose key holds "_"');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

// The entry point asks whether it is the main module, and Node reports `import.meta.url` as the
// realpath of the module while `process.argv[1]` is the path as typed. A comparison of the path
// as typed against a realpath is false for every symlink in the typed path (a symlinked script
// file, a symlinked directory, the macOS /tmp alias), and the guard then runs no check at all:
// exit 0, no output, so CI reads a pass. Both cases run the guard on a fixture that must fail.
describeIfCompose('the guard run through a symlinked path', () => {
  const IMPLICIT_NAME = 'docker-compose.override.yml';

  // A fixture whose root holds a plain override file: the one failure is that entry.
  const failingFixture = (): string => {
    const dir = fixture(null);
    fs.writeFileSync(path.join(dir, IMPLICIT_NAME), 'services: {}\n');
    return dir;
  };

  const expectOverrideFailure = (result: ReturnType<typeof runGuardAt>) => {
    expect(result.stderr).toContain(`${IMPLICIT_NAME}: ${IMPLICIT_MESSAGE}`);
    expect(result.stderr).toContain('compose isolation check failed (1)');
    expect(result.status).toBe(1);
  };

  it('runs on a symlinked directory that holds the script', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depsight-compose-guard-symlink-dir-'));
    tmpDirs.push(tmp);
    const linkDir = path.join(tmp, 'scripts-link');
    fs.symlinkSync(path.join(ROOT, 'scripts'), linkDir, 'dir');
    const result = runGuardAt(path.join(linkDir, 'check-compose-isolation.mjs'), failingFixture());
    expect(result.stdout).not.toContain('compose isolation check passed');
    expectOverrideFailure(result);
  });

  it('runs on a symlink to the script file itself', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depsight-compose-guard-symlink-file-'));
    tmpDirs.push(tmp);
    const linkFile = path.join(tmp, 'compose-guard.mjs');
    fs.symlinkSync(GUARD, linkFile, 'file');
    const result = runGuardAt(linkFile, failingFixture());
    expect(result.stdout).not.toContain('compose isolation check passed');
    expectOverrideFailure(result);
  });
});
