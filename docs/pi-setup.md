# Raspberry Pi setup

Runs the peerplay service (PeerServer signalling, WebSocket relay, static web game) on a Raspberry Pi 4/5 with a 64-bit OS, behind your existing Cloudflare tunnel.

## 1. Get the code and start it

```sh
git clone <your repo url> peerplay && cd peerplay
mkdir -p web/.well-known
docker compose up -d --build
```

The image is built on the Pi itself (`docker compose build`), so it is automatically arm64. No registry is needed.

Check it:

```sh
curl http://127.0.0.1:8080/healthz    # prints: ok
```

## 2. Web build

Put the built web game in `./web` (served at `/`). Put the Android Digital Asset Links file at
`./web/.well-known/assetlinks.json`. The folder is mounted read-only, so no restart is needed after changing files.

## 3. Route the tunnel

WebSockets work through Cloudflare tunnels by default; nothing extra to enable.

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

Create the network once (or use the one cloudflared already uses; find it with `docker network ls`):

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

## 4. CONNECTION_MODE

Set in `docker-compose.yml` under `environment:`, then `docker compose up -d`.

- `auto` (default): phones try a direct link first and fall back to the relay after 10 s.
- `peered`: direct phone-to-phone only; the relay is not used.
- `hosted`: always relay through this server.

## 5. Operations

- Health check: `http://127.0.0.1:8080/healthz` (also used by Docker's `HEALTHCHECK`).
- Update: `git pull && docker compose up -d --build`
- Logs: `docker compose logs -f`
- Stop: `docker compose down`
