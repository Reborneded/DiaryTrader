import net from 'node:net';
import { Parser } from 'pg-protocol/dist/parser';

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = 55432;
const PG_HOST = '127.0.0.1';
const PG_PORT = 5432;

let active = false;

const server = net.createServer((client) => {
    if (active) {
        client.destroy();
        return;
    }

    active = true;

    const upstream = net.connect(PG_PORT, PG_HOST);

    let closed = false;
    let startupSeen = false;
    let clientBuffer = Buffer.alloc(0);
    let commitArmed = false;
    let heldServerChunks = [];

    const backendParser = new Parser();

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

        if (!startupSeen) {
            if (clientBuffer.length < 4) return;

            const startupLength = clientBuffer.readUInt32BE(0);

            if (startupLength < 8 || startupLength > 100000) {
                closeBoth('Invalid PostgreSQL startup packet');
                return;
            }

            if (clientBuffer.length < startupLength) return;

            clientBuffer = clientBuffer.subarray(startupLength);
            startupSeen = true;
        }

        while (clientBuffer.length >= 5) {
            const type = String.fromCharCode(clientBuffer[0]);
            const length = clientBuffer.readUInt32BE(1);
            const packetLength = 1 + length;

            if (length < 4 || packetLength > 10000000) {
                closeBoth('Invalid frontend packet');
                return;
            }

            if (clientBuffer.length < packetLength) return;

            const packet = clientBuffer.subarray(0, packetLength);
            clientBuffer = clientBuffer.subarray(packetLength);

            if (type === 'Q') {
                const sql = packet
                    .subarray(5, packet.length - 1)
                    .toString('utf8')
                    .trim()
                    .replace(/;+$/, '')
                    .trim();

                if (/^COMMIT$/i.test(sql)) {
                    commitArmed = true;
                    heldServerChunks = [];
                    console.log('[proxy] COMMIT detected; holding server response');
                }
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

        if (!commitArmed) {
            client.write(data);
            return;
        }

        heldServerChunks.push(data);

        let committed = false;
        let serverError = false;

        try {
            backendParser.parse(data, (message) => {
                if (
                    message.name === 'commandComplete' &&
                    message.text === 'COMMIT'
                ) {
                    committed = true;
                }

                if (message.name === 'error') {
                    serverError = true;
                }
            });
        } catch (error) {
            console.error('[proxy] Backend parser error:', error);
            closeBoth('Backend protocol parsing failed');
            return;
        }

        if (committed) {
            console.log('[proxy] PostgreSQL confirmed COMMIT.');
            closeBoth('COMMIT acknowledgement deliberately dropped');
            return;
        }

        if (serverError) {
            console.log('[proxy] PostgreSQL returned an error; forwarding response');

            for (const chunk of heldServerChunks) {
                if (!client.destroyed) client.write(chunk);
            }

            heldServerChunks = [];
            commitArmed = false;
        }
    });

    client.on('error', (error) => {
        console.error('[proxy] Client socket:', error.message);
        closeBoth('Client socket error');
    });

    upstream.on('error', (error) => {
        console.error('[proxy] PostgreSQL socket:', error.message);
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
});