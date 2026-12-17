import net from 'node:net';

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = 40000;
const PG_HOST = '127.0.0.1';
const PG_PORT = 5432;

const MAX_PACKET_SIZE = 10_000_000;
const PROBE_PATTERN = /CREATE\s+TABLE\s+app\.commit_probe_0004\b/i;

let active = false;

const server = net.createServer((client) => {
    if (active) {
        console.error('[proxy] Rejected additional client connection');
        client.destroy();
        return;
    }

    active = true;

    const upstream = net.connect(PG_PORT, PG_HOST);

    let closed = false;
    let startupSeen = false;
    let clientBuffer = Buffer.alloc(0);
    let serverBuffer = Buffer.alloc(0);

    let probeMigrationSeen = false;
    let commitArmed = false;
    let commitDropped = false;

    function closeBoth(reason) {
        if (closed) return;
        closed = true;

        console.log(`[proxy] ${reason}`);

        client.destroy();
        upstream.destroy();
        server.close();
    }

    function inspectClient(data) {
        clientBuffer = Buffer.concat([clientBuffer, data]);

        // PostgreSQL startup packet has no message-type byte.
        if (!startupSeen) {
            if (clientBuffer.length < 4) return;

            const startupLength = clientBuffer.readUInt32BE(0);

            if (
                startupLength < 8 ||
                startupLength > MAX_PACKET_SIZE
            ) {
                closeBoth('Invalid PostgreSQL startup packet');
                return;
            }

            if (clientBuffer.length < startupLength) return;

            const startupCode = startupLength >= 8
                ? clientBuffer.readUInt32BE(4)
                : 0;

            // This test proxy intentionally supports plaintext PostgreSQL.
            if (
                startupCode === 80877103 ||
                startupCode === 80877104
            ) {
                closeBoth('SSL/GSS encryption request is not supported by this test proxy');
                return;
            }

            console.log('[proxy] PostgreSQL startup packet received');

            clientBuffer = clientBuffer.subarray(startupLength);
            startupSeen = true;
        }

        // Frontend messages: type byte + length + payload.
        while (clientBuffer.length >= 5) {
            const type = String.fromCharCode(clientBuffer[0]);
            const length = clientBuffer.readUInt32BE(1);
            const packetLength = 1 + length;

            if (
                length < 4 ||
                packetLength > MAX_PACKET_SIZE
            ) {
                closeBoth('Invalid frontend PostgreSQL packet');
                return;
            }

            if (clientBuffer.length < packetLength) return;

            const packet = clientBuffer.subarray(0, packetLength);
            clientBuffer = clientBuffer.subarray(packetLength);

            if (type !== 'Q') continue;

            const sql = packet
                .subarray(5, packet.length - 1)
                .toString('utf8')
                .trim();

            if (PROBE_PATTERN.test(sql)) {
                probeMigrationSeen = true;
                console.log('[proxy] Migration 0004 SQL detected');
            }

            if (/^COMMIT\s*;?$/i.test(sql)) {
                if (!probeMigrationSeen) {
                    console.log('[proxy] COMMIT ignored: migration 0004 not detected');
                    continue;
                }

                if (commitArmed || commitDropped) {
                    closeBoth('Unexpected repeated COMMIT');
                    return;
                }

                commitArmed = true;
                console.log('[proxy] Target COMMIT detected; monitoring server response');
            }
        }
    }

    function inspectServer(data) {
        serverBuffer = Buffer.concat([serverBuffer, data]);

        // Backend messages: type byte + length + payload.
        while (serverBuffer.length >= 5) {
            const type = String.fromCharCode(serverBuffer[0]);
            const length = serverBuffer.readUInt32BE(1);
            const packetLength = 1 + length;

            if (
                length < 4 ||
                packetLength > MAX_PACKET_SIZE
            ) {
                closeBoth('Invalid backend PostgreSQL packet');
                return;
            }

            if (serverBuffer.length < packetLength) return;

            const packet = serverBuffer.subarray(0, packetLength);
            serverBuffer = serverBuffer.subarray(packetLength);

            if (type === 'E' && commitArmed) {
                console.log('[proxy] PostgreSQL returned ErrorResponse for COMMIT');
                commitArmed = false;
            }

            if (type === 'C') {
                const tag = packet
                    .subarray(5)
                    .toString('utf8')
                    .replace(/\0.*$/s, '');

                if (commitArmed && tag === 'COMMIT') {
                    commitArmed = false;
                    commitDropped = true;

                    console.log('[proxy] PostgreSQL confirmed COMMIT');
                    console.log('[proxy] COMMIT CommandComplete deliberately dropped');

                    closeBoth('Simulated loss of COMMIT acknowledgement');
                    return;
                }
            }

            // Forward every complete backend message unless it is
            // the target COMMIT CommandComplete.
            if (!client.destroyed) {
                client.write(packet);
            }
        }
    }

    client.on('data', (data) => {
        if (closed) return;

        inspectClient(data);

        if (!closed && !upstream.destroyed) {
            upstream.write(data);
        }
    });

    upstream.on('data', (data) => {
        if (closed) return;
        inspectServer(data);
    });

    client.on('error', (error) => {
        console.error('[proxy] Client socket error:', error.message);
        closeBoth('Client socket error');
    });

    upstream.on('error', (error) => {
        console.error('[proxy] PostgreSQL socket error:', error.message);
        closeBoth('PostgreSQL socket error');
    });

    client.on('close', () => {
        if (!closed) closeBoth('Client disconnected');
    });

    upstream.on('close', () => {
        if (!closed) closeBoth('PostgreSQL disconnected');
    });
});

server.on('error', (error) => {
    console.error('[proxy] Server error:', error);
    process.exitCode = 1;
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    console.log(`[proxy] Listening on ${LISTEN_HOST}:${LISTEN_PORT}`);
    console.log(`[proxy] Forwarding to ${PG_HOST}:${PG_PORT}`);
    console.log('[proxy] Waiting for one migration connection');
    console.log('[proxy] Target: commit_probe_0004');
});
