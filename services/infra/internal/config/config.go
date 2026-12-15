package config

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Config struct {
	Address                    string
	DatabaseURL                string
	DataDir                    string
	MachineProvider            string
	DockerImage                string
	CloudHypervisor            string
	KernelImage                string
	BaseDisk                   string
	CloudNetworkTap            string
	CloudMemory                string
	CloudVCPUs                 int
	EncryptionKey              string
	GoogleReadonlyClientID     string
	GoogleReadonlyClientSecret string
	TLSCertFile                string
	TLSKeyFile                 string
	TLSCAFile                  string
	RequireSPIFFE              bool
	OTLPEndpoint               string
	RequestTimeoutMS           int
}

func Load() (Config, error) {
	c := Config{
		Address:                    env("MYMUSE_INFRA_ADDRESS", ":8789"),
		DatabaseURL:                strings.TrimSpace(os.Getenv("DATABASE_URL")),
		DataDir:                    env("DATA_DIR", ".data"),
		MachineProvider:            env("MACHINE_PROVIDER", "fake"),
		DockerImage:                env("MYMUSE_COMPUTER_IMAGE", "mymuse-computer:local"),
		CloudHypervisor:            env("CLOUD_HYPERVISOR_BIN", "cloud-hypervisor"),
		KernelImage:                strings.TrimSpace(os.Getenv("MYMUSE_GUEST_KERNEL")),
		BaseDisk:                   strings.TrimSpace(os.Getenv("MYMUSE_GUEST_DISK")),
		CloudNetworkTap:            strings.TrimSpace(os.Getenv("MYMUSE_CH_TAP")),
		CloudMemory:                env("MYMUSE_CH_MEMORY", "1G"),
		EncryptionKey:              strings.TrimSpace(os.Getenv("MYMUSE_ENCRYPTION_KEY")),
		GoogleReadonlyClientID:     strings.TrimSpace(os.Getenv("MYMUSE_GOOGLE_READONLY_CLIENT_ID")),
		GoogleReadonlyClientSecret: strings.TrimSpace(os.Getenv("MYMUSE_GOOGLE_READONLY_CLIENT_SECRET")),
		TLSCertFile:                strings.TrimSpace(os.Getenv("SERVICE_TLS_CERT_PATH")),
		TLSKeyFile:                 strings.TrimSpace(os.Getenv("SERVICE_TLS_KEY_PATH")),
		TLSCAFile:                  strings.TrimSpace(os.Getenv("SERVICE_CA_CERT_PATH")),
		RequireSPIFFE:              env("MYMUSE_REQUIRE_SPIFFE", "false") == "true",
		OTLPEndpoint:               strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")),
		RequestTimeoutMS:           envInt("MYMUSE_INFRA_TIMEOUT_MS", 15000),
	}
	c.CloudVCPUs = envInt("MYMUSE_CH_VCPUS", 2)
	if c.DatabaseURL == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	if c.MachineProvider != "fake" && c.MachineProvider != "docker" && c.MachineProvider != "cloud-hypervisor" {
		return c, errors.New("MACHINE_PROVIDER must be fake, docker or cloud-hypervisor")
	}
	absolute, err := filepath.Abs(c.DataDir)
	if err != nil {
		return c, err
	}
	c.DataDir = absolute
	return c, nil
}

func env(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func envInt(name string, fallback int) int {
	value, err := strconv.Atoi(strings.TrimSpace(os.Getenv(name)))
	if err != nil || value <= 0 {
		return fallback
	}
	return value
}
