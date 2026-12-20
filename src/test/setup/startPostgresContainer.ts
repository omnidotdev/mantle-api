// TODO: Switch back to testcontainers once Bun compatibility is confirmed
// @see https://github.com/testcontainers/testcontainers-node/issues/807
// The issue is marked resolved but still hangs with Bun as of testcontainers v11.11.0

import {
	OWNER_LABEL_SUFFIXES,
	currentOwner,
	isOrphanedContainer,
	ownerLabels,
	publishedLoopbackPort,
} from "./containerOwner";

/**
 * Label key on this repo's test containers. Its value is the owning test
 * process's pid, and labels beside it (`.host`, `.pidns`, `.boot-id`) say
 * where that pid lives (see containerOwner), so the orphan cleanup removes
 * only containers whose run has verifiably exited, never a concurrent run's
 * live database
 */
const CONTAINER_LABEL = "mantle-api-test";
// One container per test process, so concurrent runs (several worktrees, CI
// and a local run) never share, or tear down, each other's database. A pid
// alone repeats across pid namespaces and machines sharing one Docker daemon,
// so a random suffix keeps one run's name from ever matching another's live
// database. Removal goes by the container ID that `docker run -d` prints,
// except when docker run fails, before an ID exists
const CONTAINER_NAME = `mantle-api-test-postgres-${process.pid}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
// Docker Hub's official image through Google's mirror: CI runners share IPs,
// so anonymous Docker Hub pulls there hit its rate limit
const POSTGRES_IMAGE = "mirror.gcr.io/library/postgres:16-alpine";
const POSTGRES_USER = "test";
const POSTGRES_PASSWORD = "test";
const POSTGRES_DB = "mantle_api_test";

/**
 * Where to publish Postgres: on loopback only, since it trusts every
 * connection, and on `TEST_POSTGRES_PORT` when that pins a port. Otherwise
 * Docker picks a free port in the same step that binds it, so no two runs can
 * draw the same one
 */
const PUBLISH_PORT = `127.0.0.1:${process.env.TEST_POSTGRES_PORT ?? ""}:5432`;

/** Whether a process id is still running */
const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

interface PostgresContainer {
	getConnectionUri: () => string;
	stop: () => Promise<void>;
}

let container: PostgresContainer | null = null;

/**
 * Wait for PostgreSQL to be ready to accept connections.
 * Uses pg_isready first, then verifies with an actual query.
 */
const waitForPostgres = async (
	containerName: string,
	timeoutMs = 30000,
): Promise<void> => {
	const startTime = Date.now();

	// Wait for pg_isready
	while (Date.now() - startTime < timeoutMs) {
		const result = Bun.spawnSync({
			cmd: [
				"docker",
				"exec",
				containerName,
				"pg_isready",
				"-h",
				"127.0.0.1",
				"-U",
				POSTGRES_USER,
				"-d",
				POSTGRES_DB,
				"-p",
				"5432",
			],
		});

		if (result.exitCode === 0) {
			break;
		}

		await new Promise((resolve) => setTimeout(resolve, 100));
	}

	// Verify with actual query to ensure database is ready
	while (Date.now() - startTime < timeoutMs) {
		const result = Bun.spawnSync({
			cmd: [
				"docker",
				"exec",
				containerName,
				"psql",
				"-h",
				"127.0.0.1",
				"-U",
				POSTGRES_USER,
				"-d",
				POSTGRES_DB,
				"-p",
				"5432",
				"-c",
				"SELECT 1",
			],
		});

		if (result.exitCode === 0) {
			return;
		}

		await new Promise((resolve) => setTimeout(resolve, 100));
	}

	throw new Error(`PostgreSQL not ready after ${timeoutMs}ms`);
};

/**
 * Clean up test containers left behind by runs that have exited. Only
 * containers that have exited or died, and running ones whose owner is
 * verifiably gone (started on this host, in this pid namespace, since this
 * boot, by a pid no longer running), are removed, so concurrent runs keep
 * their databases even when they share the Docker daemon from another machine
 * or pid namespace (see containerOwner)
 */
export const cleanupOrphanedContainers = async (): Promise<void> => {
	try {
		const result = Bun.spawnSync({
			cmd: [
				"docker",
				"ps",
				"-a",
				"--filter",
				`label=${CONTAINER_LABEL}`,
				"--format",
				[
					"{{.ID}}",
					"{{.State}}",
					`{{.Label "${CONTAINER_LABEL}"}}`,
					...Object.values(OWNER_LABEL_SUFFIXES).map(
						(suffix) => `{{.Label "${CONTAINER_LABEL}.${suffix}"}}`,
					),
				].join("\t"),
			],
		});

		// A container from before owner labels (`mantle-api-test=true` with a
		// separate `.pid` label) is removed only once it has exited, since its
		// owner cannot be verified
		const self = currentOwner();
		const containerIds = result.stdout
			.toString()
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [
					id = "",
					state = "",
					pid = "",
					host = "",
					pidNamespace = "",
					bootId = "",
				] = line.split("\t");
				return { id, state, pid, host, pidNamespace, bootId };
			})
			.filter(
				(listed) => listed.id && isOrphanedContainer(listed, self, isAlive),
			)
			.map((listed) => listed.id);

		if (containerIds.length > 0) {
			console.log(
				`[preload] Removing ${containerIds.length} orphaned container(s)...`,
			);
			Bun.spawnSync({
				cmd: ["docker", "rm", "-f", ...containerIds],
			});
		}
	} catch {
		// Ignore errors - cleanup is best-effort
	}
};

/**
 * Fail fast when this run's container is not running. A container that died
 * (its port taken, a crash) must stop the run, never leave the tests to reach
 * some other database
 */
const assertRunning = (containerId: string): void => {
	const result = Bun.spawnSync({
		cmd: ["docker", "inspect", "-f", "{{.State.Running}}", containerId],
	});
	if (result.stdout.toString().trim() !== "true") {
		throw new Error(`Test Postgres container ${containerId} is not running`);
	}
};

/**
 * Start a PostgreSQL container for testing using Docker directly.
 * Publishes its port on loopback only, at a port Docker picks.
 */
export const startPostgresContainer = async (): Promise<PostgresContainer> => {
	// Start the container, publishing Postgres on loopback
	const startResult = Bun.spawnSync({
		cmd: [
			"docker",
			"run",
			"-d",
			"--name",
			CONTAINER_NAME,
			...Object.entries(ownerLabels(CONTAINER_LABEL, currentOwner())).flatMap(
				([key, value]) => ["--label", `${key}=${value}`],
			),
			"-p",
			PUBLISH_PORT,
			"-e",
			`POSTGRES_USER=${POSTGRES_USER}`,
			"-e",
			`POSTGRES_PASSWORD=${POSTGRES_PASSWORD}`,
			"-e",
			`POSTGRES_DB=${POSTGRES_DB}`,
			"-e",
			"POSTGRES_HOST_AUTH_METHOD=trust",
			POSTGRES_IMAGE,
		],
	});

	if (startResult.exitCode !== 0) {
		// A failed `docker run -d` can still leave the container behind (stuck in
		// `created`, which the orphan cleanup never removes). The name is unique
		// to this run, so removing by it is safe
		Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
		throw new Error(
			`Failed to start PostgreSQL container: ${startResult.stderr.toString()}`,
		);
	}

	// The ID `docker run -d` printed names exactly this run's container, so
	// teardown never touches another run's database
	const containerId = startResult.stdout.toString().trim();
	if (!/^[0-9a-f]{12,64}$/.test(containerId)) {
		// The name is unique to this run, so removing by it is safe here
		Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
		throw new Error(
			`Unexpected container ID from docker run: ${JSON.stringify(containerId)}`,
		);
	}

	// Reaper: remove the container once this process exits, however it exits.
	// `bun test` emits no `exit` event, and a hook that times out or a killed
	// run skips the preload's teardown. Limits: Ctrl-C kills the whole process
	// group, the reaper included, and a pid reused within its ~1s poll keeps it
	// waiting on the new process
	Bun.spawn({
		cmd: [
			"sh",
			"-c",
			`while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${containerId} >/dev/null 2>&1`,
		],
		stdio: ["ignore", "ignore", "ignore"],
	}).unref();

	// The port Docker bound for this container, in the same step that published
	// it, so the tests reach this run's database and no other
	const port = publishedLoopbackPort(
		Bun.spawnSync({
			cmd: ["docker", "port", containerId, "5432/tcp"],
		}).stdout.toString(),
	);
	if (!port) {
		Bun.spawnSync({ cmd: ["docker", "rm", "-f", containerId] });
		throw new Error(`No loopback port published for container ${containerId}`);
	}

	const connectionUri = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${port}/${POSTGRES_DB}`;

	// Tracked before the wait, so a start that never becomes ready is still
	// torn down
	container = {
		getConnectionUri: () => connectionUri,
		stop: async () => {
			Bun.spawnSync({ cmd: ["docker", "rm", "-f", containerId] });
		},
	};

	// Wait for PostgreSQL to be ready
	assertRunning(containerId);
	await waitForPostgres(containerId);
	assertRunning(containerId);

	return container;
};

/**
 * Get the running container instance.
 */
export const getContainer = (): PostgresContainer | null => container;

/**
 * Stop the PostgreSQL container.
 */
export const stopPostgresContainer = async (): Promise<void> => {
	if (container) {
		await container.stop();
		container = null;
	}
};
