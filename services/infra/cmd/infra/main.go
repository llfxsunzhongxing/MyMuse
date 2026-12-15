package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/mymuse/personal-agent/services/infra/internal/api"
	"github.com/mymuse/personal-agent/services/infra/internal/config"
	"github.com/mymuse/personal-agent/services/infra/internal/credentials"
	"github.com/mymuse/personal-agent/services/infra/internal/machine"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.37.0"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	shutdownTrace, err := configureTelemetry(ctx, cfg)
	if err != nil {
		log.Fatal(err)
	}
	defer shutdownTrace()

	key := cfg.EncryptionKey
	if key == "" && cfg.MachineProvider == "fake" {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			log.Fatal(err)
		}
		key = base64.StdEncoding.EncodeToString(raw)
		log.Print("WARNING: using an ephemeral credential key in fake development mode")
	}
	credentialStore, err := credentials.New(ctx, cfg.DatabaseURL, key)
	if err != nil {
		log.Fatal(err)
	}
	defer credentialStore.Close()
	google, err := credentials.NewGoogleCalendar(cfg.GoogleReadonlyClientID, cfg.GoogleReadonlyClientSecret)
	if err != nil {
		log.Fatal(err)
	}
	credentialStore.SetGoogleCalendar(google)
	if input, configured, err := credentials.EnvironmentInput(os.Getenv); err != nil {
		log.Fatal(err)
	} else if configured {
		credential, err := credentialStore.UpsertEnvironment(ctx, input)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("Imported environment credential %s for %s", credential.ID, credential.Target)
	}

	var provider machine.Provider
	switch cfg.MachineProvider {
	case "fake":
		provider = machine.NewFake(cfg.DataDir)
	case "docker":
		provider = machine.NewDocker(cfg.DockerImage)
	case "cloud-hypervisor":
		provider = machine.NewCloudHypervisor(
			cfg.DataDir, cfg.CloudHypervisor, cfg.KernelImage, cfg.BaseDisk,
			cfg.CloudNetworkTap, cfg.CloudMemory, cfg.CloudVCPUs,
		)
	default:
		log.Fatalf("unsupported machine provider %q", cfg.MachineProvider)
	}

	tlsConfig, err := api.TLSConfig(cfg.TLSCertFile, cfg.TLSKeyFile, cfg.TLSCAFile)
	if err != nil {
		log.Fatal(err)
	}
	if cfg.RequireSPIFFE && tlsConfig == nil {
		log.Fatal("MYMUSE_REQUIRE_SPIFFE requires the SVID, private key and trust bundle")
	}
	server := &http.Server{
		Addr:              cfg.Address,
		Handler:           api.New(provider, credentialStore, cfg.RequireSPIFFE),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 20,
		TLSConfig:         tlsConfig,
	}
	go func() {
		log.Printf("MyMuse infrastructure API (%s) listening on %s", provider.Name(), cfg.Address)
		var serveErr error
		if tlsConfig != nil {
			listener, err := tls.Listen("tcp", cfg.Address, tlsConfig)
			if err != nil {
				log.Fatal(err)
			}
			serveErr = server.Serve(listener)
		} else {
			serveErr = server.ListenAndServe()
		}
		if !errors.Is(serveErr, http.ErrServerClosed) {
			log.Fatal(serveErr)
		}
	}()
	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		log.Printf("shutdown: %v", err)
	}
}

func configureTelemetry(ctx context.Context, cfg config.Config) (func(), error) {
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))
	options := []sdktrace.TracerProviderOption{
		sdktrace.WithResource(resource.NewWithAttributes(
			semconv.SchemaURL,
			semconv.ServiceName("mymuse-infra"),
			semconv.ServiceVersion("0.1.0"),
		)),
	}
	if cfg.OTLPEndpoint != "" {
		exporter, err := otlptracehttp.New(ctx, otlptracehttp.WithEndpointURL(cfg.OTLPEndpoint))
		if err != nil {
			return nil, err
		}
		options = append(options, sdktrace.WithBatcher(exporter))
	}
	provider := sdktrace.NewTracerProvider(options...)
	otel.SetTracerProvider(provider)
	return func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = provider.Shutdown(shutdownCtx)
	}, nil
}
