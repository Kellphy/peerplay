# Raspberry Pi setup

Runs the peerplay service (PeerServer signalling, WebSocket relay, static web game) on a Raspberry Pi 4/5 with a 64-bit OS, behind your existing Cloudflare tunnel.

## 1. Get the code and start it

```sh
git clone <your repo url> peerplay && cd peerplay
mkdir -p web/.well-known
docker compose up -d --build
```

Create `web/` (and `web/.well-known/`) before the first `docker compose up`, or the bind mount fails or creates the folder as root.

The image is built on the Pi itself (`docker compose build`), so it is automatically arm64. No registry is needed.

Check it:

```sh
curl http://127.0.0.1:8080/healthz    # prints: ok
```

## 2. Web build

Put the built web game in `./web` (served at `/`). Put the Android Digital Asset Links file at
`./web/.well-known/assetlinks.json`. The folder is mounted read-only, so no restart is needed after changing files.

## 3. Route the tunnel

WebSockets work through Cloudflare tunnels by default; nothing extra to enable. Cloudflare terminates TLS at its edge, so the domain's SSL/TLS mode does not matter for this `http://` origin.

### A. cloudflared runs as a system service on the Pi

The service is on the same host, so `localhost:8080` (published on `127.0.0.1`) works.

- Dashboard: Zero Trust → Networks → Tunnels → your tunnel → Public Hostname → Add: hostname `play.kellphy.com`, service type `HTTP`, URL `localhost:8080`.
- Or `config.yml`:

```yaml
ingress:
  - hostname: play.kellphy.com
    service: http://localhost:8080
  # ...your existing rules...
  - service: http_status:404
```

Then `sudo systemctl restart cloudflared`.

### B. cloudflared runs in Docker

A container cannot reach the host's `127.0.0.1`. Put both on one Docker network and route to the service name.

Create the network once (or use the one cloudflared already uses; find it with `docker network ls`). It must exist before `docker compose up`, or Compose fails with `network tunnel declared as external, but could not be found`:

```sh
docker network create tunnel
```

Add to cloudflared's compose file:

```yaml
services:
  cloudflared:
    # ...existing config...
    networks: [tunnel]
networks:
  tunnel:
    external: true
```

Add to peerplay's `docker-compose.yml`:

```yaml
services:
  peerplay:
    # ...existing config...
    networks: [tunnel]
networks:
  tunnel:
    external: true
```

Route to `http://peerplay:8080`:

- Dashboard: Public Hostname → `play.kellphy.com`, type `HTTP`, URL `peerplay:8080`.
- Or `config.yml`:

```yaml
ingress:
  - hostname: play.kellphy.com
    service: http://peerplay:8080
  - service: http_status:404
```

Then `docker compose restart cloudflared`.

## 4. If port 8080 is already in use

The compose file publishes `127.0.0.1:8080:8080`. If something else on the Pi already uses port 8080, `docker compose up` fails with `Bind for 127.0.0.1:8080 failed: port is already allocated` (another container) or `bind: address already in use` (another process). Find the owner:

```sh
sudo ss -ltnp | grep 8080
```

Change only the host side of the port mapping in `docker-compose.yml`, for example:

```yaml
    ports:
      - "127.0.0.1:18080:8080"
```

Then:

- Route (system cloudflared): service `http://localhost:18080` (dashboard or `config.yml`).
- Health check and curl: `curl http://127.0.0.1:18080/healthz`.
- Docker-network route (`http://peerplay:8080`) stays unchanged, because it uses the container port.

Run `docker compose up -d` again after the change.

## 5. CONNECTION_MODE

Set in `docker-compose.yml` under `environment:`, then `docker compose up -d`.

- `auto` (default): phones try a direct link first and fall back to the relay after 6 s (at once if the direct attempt fails).
- `peered`: direct phone-to-phone only; the relay is not used.
- `hosted`: always relay through this server.

`HOST_GRACE_MS` (default `180000`, 3 minutes): how long a room stays reserved for its host after the host's connection drops, so the host can reconnect or restart its app and keep the same code.

## 6. Operations

- Health check: `http://127.0.0.1:8080/healthz` (also used by Docker's `HEALTHCHECK`).
- Update: `git pull && docker compose up -d --build`
- Logs: `docker compose logs -f`
- Stop: `docker compose down`
