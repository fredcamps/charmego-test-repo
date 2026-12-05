# charmego

A Graph/Vector in memory/persist storage database written in Go

## Installation

```bash
go get github.com/fredcamps/charmego
```

## Usage

```go
import "github.com/fredcamps/charmego"
```

### Server and web UI backend

```bash
# gRPC server (127.0.0.1:9090); the admin password needs 8+ bytes
CHARMEGO_ADMIN_PASSWORD=change-me-now go run ./cmd/server

# web backend (http://127.0.0.1:8080), in another terminal
go run ./web-ui/backend
```

See [docs/WEBUI.md](docs/WEBUI.md) for flags and deployment.

## Documentation

See [docs](./docs) for detailed documentation.

## License

See [LICENSE](./LICENSE) file.
