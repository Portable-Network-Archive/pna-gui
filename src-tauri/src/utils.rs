use std::{
    fs,
    io::{self, BufReader, Read, Seek},
    path::Path,
};

use libpna::{Archive, Chunk, ChunkType, Encryption, ReadEntry};

pub(crate) const COMBINE_PARTS: &str = "Combine the split archive parts before using this archive.";

#[derive(Debug)]
pub(crate) struct SplitArchive;

impl std::fmt::Display for SplitArchive {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(COMBINE_PARTS)
    }
}

impl std::error::Error for SplitArchive {}

pub(crate) fn require_single_volume(ty: ChunkType, data: &[u8]) -> io::Result<()> {
    // AHED ends with the zero-based, big-endian volume number.
    if ty == ChunkType::ANXT || (ty == ChunkType::AHED && data.len() == 8 && data[4..] != [0; 4]) {
        return Err(io::Error::new(io::ErrorKind::Unsupported, SplitArchive));
    }
    Ok(())
}

fn first_volume_header(reader: &mut impl Read) -> io::Result<()> {
    libpna::io::read_signature(reader)?;
    let header = libpna::io::read_chunk(reader, 8)?;
    if header.ty() != ChunkType::AHED || header.data().len() != 8 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid archive header",
        ));
    }
    require_single_volume(header.ty(), header.data())
}

pub(crate) fn read_first_volume(mut file: fs::File) -> io::Result<Archive<fs::File>> {
    first_volume_header(&mut file)?;
    file.rewind()?;
    Archive::read_header(file)
}

pub(crate) fn read_single_archive(mut file: fs::File) -> io::Result<Archive<fs::File>> {
    let mut reader = BufReader::new(&mut file);
    first_volume_header(&mut reader)?;
    loop {
        let (ty, _) = libpna::io::skip_chunk(&mut reader)?;
        if ty == ChunkType::AEND {
            break;
        }
        require_single_volume(ty, &[])?;
    }
    file.rewind()?;
    Archive::read_header(file)
}

pub(crate) fn encode_hex(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(bytes)
}

pub(crate) fn is_encrypted<P: AsRef<Path>>(path: P) -> io::Result<bool> {
    let file = fs::File::open(path)?;
    let mut archive = read_single_archive(file)?;
    for entry in archive.entries() {
        let encryption = match entry? {
            ReadEntry::Normal(entry) => entry.encryption(),
            ReadEntry::Solid(entry) => entry.encryption(),
        };
        match encryption {
            Encryption::NO => (),
            _ => return Ok(true),
        }
    }
    Ok(false)
}
