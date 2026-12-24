package files

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"
)

// upload collects the chunks of a file beside its destination and publishes the whole.
func (s share) upload(op operation) (out result, _ error) {
	if !validDigest(op.Digest) || op.Size < 0 || op.Offset < 0 || op.Offset > op.Size {
		return out, invalid
	}
	// Separate namespaces on re-pairing. The hub can never supply a staging path.
	key := digest([]byte(s.namespace + "\x00" + op.Path + "\x00" + op.Digest))
	tmp := path.Join(path.Dir(op.Path), ".vch-upload-"+key)
	if op.Op == "begin" {
		return s.beginUpload(op, key, tmp)
	}
	if err := s.relocateLegacyUpload(op, key, tmp); err != nil {
		return out, err
	}
	info, err := s.root.Lstat(tmp)
	if err != nil || !info.Mode().IsRegular() {
		return out, changed
	}
	if op.Op == "chunk" {
		return s.uploadChunk(op, tmp)
	}
	return s.publishUpload(op, tmp)
}

// beginUpload answers how much of the file is here already.
func (s share) beginUpload(op operation, key, tmp string) (out result, returnErr error) {
	created := false
	defer func() {
		if created {
			returnErr = afterMutation(returnErr)
		}
	}()
	if err := s.ensureStageDir(); err != nil {
		return out, err
	}
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	cur, err := s.root.OpenRoot(".")
	if err != nil {
		return out, err
	}
	for _, part := range strings.Split(path.Dir(op.Path), "/") {
		if part == "." {
			continue
		}
		if err := op.beforeWrite(); err != nil {
			cur.Close()
			return out, err
		}
		mkdirErr := cur.Mkdir(part, 0750)
		if mkdirErr == nil {
			created = true
			mkdirErr = s.syncRoot(cur)
		}
		if mkdirErr != nil && !errors.Is(mkdirErr, fs.ErrExist) {
			cur.Close()
			return out, mkdirErr
		}
		info, err := cur.Lstat(part)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !exactEntry(cur, part, info) {
			cur.Close()
			return out, denied
		}
		next, err := cur.OpenRoot(part)
		cur.Close()
		if err != nil {
			return out, err
		}
		actual, err := next.Stat(".")
		if err != nil || !os.SameFile(info, actual) {
			next.Close()
			return out, changed
		}
		cur = next
	}
	cur.Close()
	if err := s.trackUpload(key, op.Path); err != nil {
		return out, err
	}
	if err := s.relocateLegacyUpload(op, key, tmp); err != nil {
		return out, err
	}
	f, err := s.openRegular(tmp, os.O_RDWR|os.O_CREATE)
	if err != nil {
		return out, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return out, err
	}
	out.Offset = st.Size()
	if out.Offset > op.Size {
		return out, changed
	}
	return out, s.syncParent(tmp)
}

func (s share) uploadChunk(op operation, tmp string) (out result, _ error) {
	if len(op.Data) == 0 || len(op.Data) > chunkSize || int64(len(op.Data)) > op.Size-op.Offset || digest(op.Data) != op.ChunkDigest {
		return out, invalid
	}
	f, err := s.openRegular(tmp, os.O_RDWR)
	if err != nil {
		return out, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return out, err
	}
	if st.Size() != op.Offset {
		return out, changed
	}
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	for i := 0; i < len(op.Data); {
		if err = op.beforeWrite(); err != nil {
			return out, errors.Join(err, afterMutation(f.Truncate(op.Offset)))
		}
		end := min(i+64*1024, len(op.Data))
		if _, err = f.WriteAt(op.Data[i:end], op.Offset+int64(i)); err != nil {
			return out, errors.Join(err, afterMutation(f.Truncate(op.Offset)))
		}
		i = end
	}
	if err = f.Sync(); err != nil {
		return out, afterMutation(err)
	}
	out.Offset = op.Offset + int64(len(op.Data))
	return out, nil
}

func (s share) publishUpload(op operation, tmp string) (out result, _ error) {
	parent, err := s.openParent(op.Path)
	if err != nil {
		return out, err
	}
	defer parent.Close()
	pinned := share{root: parent}
	published, err := s.publishVerifiedUpload(op, parent, path.Base(tmp))
	if err != nil {
		return out, err
	}
	out.Entry, err = pinned.publishedEntry(path.Base(op.Path), published)
	return out, afterMutation(err)
}
