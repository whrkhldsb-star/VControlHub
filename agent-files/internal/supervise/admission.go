package supervise

import (
	"sync"
	"time"
)

// AdmissionRecheck is how often a held channel looks at its admission between
// polls, so it takes work promptly once the admission opens.
const AdmissionRecheck = 200 * time.Millisecond

// Admission holds back new work while the update activation that started this
// process is unconfirmed: an updater can still restore the previous executable
// and stop this one, so it must not claim a command or file write it might not
// finish. Polls that claim nothing, receipts and heartbeats continue. It opens
// once and stays open. A nil Admission is always open.
type Admission struct {
	opened chan struct{}
	once   sync.Once
}

// NewHeldAdmission returns an admission that stays held until Open.
func NewHeldAdmission() *Admission {
	return &Admission{opened: make(chan struct{})}
}

// Held reports whether new work must still be refused.
func (a *Admission) Held() bool {
	if a == nil {
		return false
	}
	select {
	case <-a.opened:
		return false
	default:
		return true
	}
}

// Open admits new work from now on.
func (a *Admission) Open() {
	if a != nil {
		a.once.Do(func() { close(a.opened) })
	}
}
