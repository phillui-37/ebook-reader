#[cfg(not(target_os = "android"))]
mod platform {
    use std::fs::{File, TryLockError};
    use std::io;

    pub(crate) fn lock_exclusive(file: &File) -> io::Result<()> {
        file.lock()
    }

    pub(crate) fn try_lock_exclusive(file: &File) -> Result<(), TryLockError> {
        file.try_lock()
    }
}

#[cfg(target_os = "android")]
mod platform {
    use std::ffi::c_int;
    use std::fs::{File, TryLockError};
    use std::io;
    use std::os::fd::AsRawFd;

    // Linux/Android <sys/file.h> constants (identical across all Android ABIs).
    const LOCK_EX: c_int = 2;
    const LOCK_NB: c_int = 4;

    extern "C" {
        fn flock(fd: c_int, operation: c_int) -> c_int;
    }

    pub(crate) fn lock_exclusive(file: &File) -> io::Result<()> {
        loop {
            let ret = unsafe { flock(file.as_raw_fd(), LOCK_EX) };
            if ret == 0 {
                return Ok(());
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
    }

    pub(crate) fn try_lock_exclusive(file: &File) -> Result<(), TryLockError> {
        loop {
            let ret = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
            if ret == 0 {
                return Ok(());
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            if err.kind() == io::ErrorKind::WouldBlock {
                return Err(TryLockError::WouldBlock);
            }
            return Err(TryLockError::Error(err));
        }
    }
}

pub(crate) use platform::{lock_exclusive, try_lock_exclusive};

#[cfg(test)]
mod tests {
    use super::{lock_exclusive, try_lock_exclusive};
    use std::fs::{OpenOptions, TryLockError};

    #[test]
    fn exclusive_lock_blocks_second_handle_until_released() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.lock");
        let first = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).unwrap();
        let second = OpenOptions::new().read(true).write(true).open(&path).unwrap();
        lock_exclusive(&first).unwrap();
        assert!(matches!(try_lock_exclusive(&second), Err(TryLockError::WouldBlock)));
        drop(first);
        try_lock_exclusive(&second).unwrap();
    }
}
