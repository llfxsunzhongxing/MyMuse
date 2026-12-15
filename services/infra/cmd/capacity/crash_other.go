//go:build !linux

package main

import (
	"context"
	"errors"
)

func crashVM(context.Context, int, string) error {
	return errors.New("the Cloud Hypervisor crash benchmark requires Linux pidfd support")
}
