package files

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestNestedRootChecksStoredEntryName(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.Mkdir("nested", 0700); err != nil {
		t.Fatal(err)
	}
	child, err := root.OpenRoot("nested")
	if err != nil {
		t.Fatal(err)
	}
	defer child.Close()
	const name = "Exact File Name.txt"
	if err := child.WriteFile(name, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := child.Lstat(name)
	if err != nil || !exactEntry(child, name, info) {
		t.Fatal("lost entry under nested root", err)
	}
	if exactEntry(child, "exact file name.txt", info) || exactEntry(child, "EXACTF~1.TXT", info) {
		t.Fatal("accepted an alias for the granted name")
	}
}

func TestPrivateDirectoryTokenOwners(t *testing.T) {
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	owner, err := tokenOwner(token)
	if err != nil {
		t.Fatal(err)
	}
	for _, sid := range []*windows.SID{user.User.Sid, owner} {
		if !validDirectoryOwner(sid, user.User.Sid, owner) {
			t.Fatalf("rejected process SID %s", sid)
		}
	}
	sid := func(value string) *windows.SID {
		t.Helper()
		id, err := windows.StringToSid(value)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	account, admin, system, other := sid("S-1-5-21-1-2-3-1001"), sid("S-1-5-32-544"), sid("S-1-5-18"), sid("S-1-5-21-1-2-3-1002")
	if !validDirectoryOwner(account, account, admin) || !validDirectoryOwner(admin, account, admin) ||
		!validDirectoryOwner(system, system, admin) {
		t.Fatal("rejected an elevated user, default owner or SYSTEM process")
	}
	if validDirectoryOwner(other, account, admin) || validDirectoryOwner(admin, account, account) ||
		validDirectoryOwner(system, account, admin) || validDirectoryOwner(nil, account, admin) {
		t.Fatal("accepted an owner outside the process token")
	}
}

func TestPrivateDirectoryRejectsOtherWritableACL(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	sid := user.User.Sid.String()
	sd, err := windows.SecurityDescriptorFromString("O:" + sid + "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + sid + ")(A;OICI;FW;;;BU)")
	if err != nil {
		t.Fatal(err)
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	name, err := windows.UTF16PtrFromString(filepath.Join(root.Name(), "stage"))
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.CreateDirectory(name, &sa); err != nil {
		t.Fatal(err)
	}
	if dir, err := openPrivateDirectory(root, "stage"); !errors.Is(err, denied) {
		if dir != nil {
			dir.Close()
		}
		t.Fatalf("expected denial for writable Users ACE, got %v", err)
	}
}
