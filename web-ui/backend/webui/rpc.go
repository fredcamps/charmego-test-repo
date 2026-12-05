package webui

import (
	"errors"
	"io"
	"net/http"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"

	_ "github.com/fredcamps/charmego/internal/server/gen/charmego/v1" // registers charmego.v1 descriptors
)

const (
	maxRPCBody  = 8 << 20
	protoPkg    = "charmego.v1."
	unreachable = "cannot reach CharmeGo"
)

// rpcServices are the services whose unary methods are all callable.
var rpcServices = map[string]bool{
	"DefinitionService": true, "DataService": true, "QueryService": true, "ControlService": true,
}

// rpcMonitor are the only callable MonitorService methods.
var rpcMonitor = map[string]bool{"Health": true, "Stats": true}

// rpcMethod resolves service/method against the registered descriptors and
// the allowlist. It reports false for anything not callable.
func rpcMethod(service, method string) (protoreflect.MethodDescriptor, bool) {
	switch {
	case rpcServices[service]:
	case service == "MonitorService" && rpcMonitor[method]:
	default:
		return nil, false
	}
	d, err := protoregistry.GlobalFiles.FindDescriptorByName(protoreflect.FullName(protoPkg + service))
	if err != nil {
		return nil, false
	}
	sd, ok := d.(protoreflect.ServiceDescriptor)
	if !ok {
		return nil, false
	}
	md := sd.Methods().ByName(protoreflect.Name(method))
	if md == nil || md.IsStreamingClient() || md.IsStreamingServer() {
		return nil, false
	}
	return md, true
}

func writeJSONError(w http.ResponseWriter, c codes.Code, msg string) {
	writeJSON(w, httpStatus(c), apiError{Code: codeName(c), Message: msg})
}

func (h *Handler) handleRPC(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeJSON(w, http.StatusMethodNotAllowed, apiError{Code: "METHOD_NOT_ALLOWED", Message: "use POST"})
		return
	}
	service, method := r.PathValue("service"), r.PathValue("method")
	md, ok := rpcMethod(service, method)
	if !ok {
		writeJSONError(w, codes.NotFound, "unknown method "+service+"/"+method)
		return
	}
	ctx := r.Context()
	sess, authed := h.sessionFrom(r)
	switch {
	case authed:
		ctx = bearer(ctx, sess.Token)
	case service == "MonitorService" && method == "Health":
	default:
		h.clearCookie(w)
		writeJSONError(w, codes.Unauthenticated, "no valid session")
		return
	}

	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRPCBody))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeJSONError(w, codes.ResourceExhausted, "request body too large")
		} else {
			writeJSONError(w, codes.InvalidArgument, "cannot read request body")
		}
		return
	}
	if len(raw) == 0 {
		raw = []byte("{}")
	}
	in, err := protoregistry.GlobalTypes.FindMessageByName(md.Input().FullName())
	if err != nil {
		writeJSONError(w, codes.NotFound, "unknown method "+service+"/"+method)
		return
	}
	out, err := protoregistry.GlobalTypes.FindMessageByName(md.Output().FullName())
	if err != nil {
		writeJSONError(w, codes.NotFound, "unknown method "+service+"/"+method)
		return
	}
	req, resp := in.New().Interface(), out.New().Interface()
	if err := (protojson.UnmarshalOptions{DiscardUnknown: false}).Unmarshal(raw, req); err != nil {
		writeJSONError(w, codes.InvalidArgument, err.Error())
		return
	}
	if err := h.conn.Invoke(ctx, "/"+protoPkg+service+"/"+method, req, resp); err != nil {
		if status.Code(err) == codes.Unavailable {
			writeJSONError(w, codes.Unavailable, unreachable)
			return
		}
		h.writeError(w, err)
		return
	}
	b, err := (protojson.MarshalOptions{EmitUnpopulated: true}).Marshal(resp)
	if err != nil {
		writeJSONError(w, codes.Internal, "cannot encode response")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(b)
}
