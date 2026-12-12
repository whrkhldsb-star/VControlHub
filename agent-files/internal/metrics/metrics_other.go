//go:build !linux && !windows

package metrics

import (
	"context"
	"errors"
)

func sample(context.Context) (report, error) { return report{}, errors.ErrUnsupported }
