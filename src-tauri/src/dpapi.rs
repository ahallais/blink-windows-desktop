//! Windows DPAPI wrappers: the saved session is only readable by the current Windows user.

use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB},
};

fn run(protect: bool, data: &[u8]) -> Option<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: `input` points at `data` for the duration of the call; on success the API
    // allocates `output.pbData`, which is copied and then released with LocalFree.
    unsafe {
        let ok = if protect {
            CryptProtectData(&input, null(), null(), null(), null(), 0, &mut output)
        } else {
            CryptUnprotectData(&input, null_mut(), null(), null(), null(), 0, &mut output)
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let out = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as _);
        Some(out)
    }
}

pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
    run(true, data)
}

pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
    run(false, data)
}
