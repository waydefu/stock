import {createHash} from "node:crypto";
import {crc32,deflateRawSync,inflateRawSync} from "node:zlib";

const EOCD_SIG=0x06054b50;
const CD_SIG=0x02014b50;
const LFH_SIG=0x04034b50;
const MAX_UNCOMPRESSED_BYTES=512*1024*1024;

function codedError(code,message){
  const err=new Error(`${code}: ${message}`);
  err.code=code;
  return err;
}

function assertSafeEntryName(name){
  if(!name||name.includes("\0")||name.startsWith("/")||name.startsWith("\\")||/^[A-Za-z]:/.test(name)){
    throw codedError("CORRUPT_ARCHIVE",`Unsafe archive entry name: ${name}`);
  }
  const segments=name.split(/[\\/]/);
  if(segments.some(seg=>seg===".."||seg===""||seg===".")){
    throw codedError("CORRUPT_ARCHIVE",`Path traversal or invalid segment in archive entry: ${name}`);
  }
}

export function verifyChecksum(zipBuffer,checksumText,expectedFilename=null){
  if(!Buffer.isBuffer(zipBuffer)){
    throw codedError("INVALID_CHECKSUM","zipBuffer must be a Buffer");
  }
  if(typeof checksumText!=="string"){
    throw codedError("INVALID_CHECKSUM","Checksum file must be text");
  }
  const line=checksumText.trim().split(/\r?\n/)[0]?.trim()??"";
  const match=line.match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
  if(!match){
    throw codedError("INVALID_CHECKSUM",`Malformed checksum line: ${line.slice(0,80)}`);
  }
  const expectedHash=match[1].toLowerCase();
  const listedName=match[2]?.trim();
  if(expectedFilename&&listedName&&listedName!==expectedFilename){
    throw codedError("INVALID_CHECKSUM",`Checksum filename mismatch: expected ${expectedFilename}, got ${listedName}`);
  }
  const actualHash=createHash("sha256").update(zipBuffer).digest("hex");
  if(actualHash!==expectedHash){
    throw codedError("INVALID_CHECKSUM",`SHA-256 mismatch: expected ${expectedHash}, got ${actualHash}`);
  }
  return actualHash;
}

function findEocdOffset(buf){
  if(buf.length<22)throw codedError("CORRUPT_ARCHIVE","Buffer too small for ZIP EOCD");
  const minOffset=Math.max(0,buf.length-22-65535);
  for(let i=buf.length-22;i>=minOffset;i--){
    if(buf.readUInt32LE(i)===EOCD_SIG){
      const commentLen=buf.readUInt16LE(i+20);
      if(i+22+commentLen===buf.length)return i;
    }
  }
  throw codedError("CORRUPT_ARCHIVE","ZIP End of Central Directory not found");
}

export function extractSingleFileZip(zipBuffer){
  if(!Buffer.isBuffer(zipBuffer)){
    throw codedError("CORRUPT_ARCHIVE","zipBuffer must be a Buffer");
  }
  const eocdOffset=findEocdOffset(zipBuffer);
  const diskNum=zipBuffer.readUInt16LE(eocdOffset+4);
  const cdDisk=zipBuffer.readUInt16LE(eocdOffset+6);
  const entriesOnDisk=zipBuffer.readUInt16LE(eocdOffset+8);
  const totalEntries=zipBuffer.readUInt16LE(eocdOffset+10);
  const cdSize=zipBuffer.readUInt32LE(eocdOffset+12);
  const cdOffset=zipBuffer.readUInt32LE(eocdOffset+16);

  if(diskNum!==0||cdDisk!==0){
    throw codedError("CORRUPT_ARCHIVE","Multi-disk ZIP archives are unsupported");
  }
  if(totalEntries!==1||entriesOnDisk!==1){
    throw codedError("CORRUPT_ARCHIVE",`Expected exactly 1 entry in ZIP, found ${totalEntries}`);
  }
  if(cdOffset+cdSize>eocdOffset||cdSize<46){
    throw codedError("CORRUPT_ARCHIVE","Central Directory bounds exceed archive");
  }
  if(zipBuffer.readUInt32LE(cdOffset)!==CD_SIG){
    throw codedError("CORRUPT_ARCHIVE","Invalid Central Directory signature");
  }

  const flags=zipBuffer.readUInt16LE(cdOffset+8);
  if(flags&0x01){
    throw codedError("CORRUPT_ARCHIVE","Encrypted ZIP entries are unsupported");
  }
  const method=zipBuffer.readUInt16LE(cdOffset+10);
  const expectedCrc=zipBuffer.readUInt32LE(cdOffset+16);
  const compressedSize=zipBuffer.readUInt32LE(cdOffset+20);
  const uncompressedSize=zipBuffer.readUInt32LE(cdOffset+24);
  const nameLen=zipBuffer.readUInt16LE(cdOffset+28);
  const extraLen=zipBuffer.readUInt16LE(cdOffset+30);
  const commentLen=zipBuffer.readUInt16LE(cdOffset+32);
  const lfhOffset=zipBuffer.readUInt32LE(cdOffset+42);

  if(cdOffset+46+nameLen+extraLen+commentLen>cdOffset+cdSize){
    throw codedError("CORRUPT_ARCHIVE","Central Directory entry exceeds directory size");
  }
  if(uncompressedSize>MAX_UNCOMPRESSED_BYTES){
    throw codedError("CORRUPT_ARCHIVE",`Entry exceeds max uncompressed size: ${uncompressedSize}`);
  }

  const entryName=zipBuffer.subarray(cdOffset+46,cdOffset+46+nameLen).toString("utf8");
  assertSafeEntryName(entryName);

  if(lfhOffset+30>cdOffset){
    throw codedError("CORRUPT_ARCHIVE","Local File Header offset out of bounds");
  }
  if(zipBuffer.readUInt32LE(lfhOffset)!==LFH_SIG){
    throw codedError("CORRUPT_ARCHIVE","Invalid Local File Header signature");
  }
  const lfhNameLen=zipBuffer.readUInt16LE(lfhOffset+26);
  const lfhExtraLen=zipBuffer.readUInt16LE(lfhOffset+28);
  const dataStart=lfhOffset+30+lfhNameLen+lfhExtraLen;
  const dataEnd=dataStart+compressedSize;
  if(dataEnd>cdOffset){
    throw codedError("CORRUPT_ARCHIVE","Compressed payload overlaps Central Directory");
  }
  const compressed=zipBuffer.subarray(dataStart,dataEnd);

  let payload;
  if(method===0){
    payload=Buffer.from(compressed);
  }else if(method===8){
    try{
      payload=inflateRawSync(compressed,{maxOutputLength:MAX_UNCOMPRESSED_BYTES});
    }catch(err){
      throw codedError("CORRUPT_ARCHIVE",`Deflate decompression failed: ${err.message}`);
    }
  }else{
    throw codedError("CORRUPT_ARCHIVE",`Unsupported ZIP compression method: ${method}`);
  }

  if(payload.length!==uncompressedSize){
    throw codedError("CORRUPT_ARCHIVE",`Uncompressed size mismatch: expected ${uncompressedSize}, got ${payload.length}`);
  }
  const actualCrc=crc32(payload)>>>0;
  if(actualCrc!==expectedCrc){
    throw codedError("CORRUPT_ARCHIVE",`CRC-32 mismatch: expected ${expectedCrc}, got ${actualCrc}`);
  }

  return {filename:entryName,content:payload};
}

export function buildSingleEntryZip(filename,contentInput,{method=8}={}){
  assertSafeEntryName(filename);
  const content=Buffer.isBuffer(contentInput)?contentInput:Buffer.from(contentInput,"utf8");
  const nameBuf=Buffer.from(filename,"utf8");
  const crc=crc32(content)>>>0;
  const compressed=method===0?content:deflateRawSync(content);

  const lfh=Buffer.alloc(30+nameBuf.length);
  lfh.writeUInt32LE(LFH_SIG,0);
  lfh.writeUInt16LE(20,4);
  lfh.writeUInt16LE(0,6);
  lfh.writeUInt16LE(method,8);
  lfh.writeUInt16LE(0,10);
  lfh.writeUInt16LE(0,12);
  lfh.writeUInt32LE(crc,14);
  lfh.writeUInt32LE(compressed.length,18);
  lfh.writeUInt32LE(content.length,22);
  lfh.writeUInt16LE(nameBuf.length,26);
  lfh.writeUInt16LE(0,28);
  nameBuf.copy(lfh,30);

  const cdOffset=lfh.length+compressed.length;
  const cd=Buffer.alloc(46+nameBuf.length);
  cd.writeUInt32LE(CD_SIG,0);
  cd.writeUInt16LE(20,4);
  cd.writeUInt16LE(20,6);
  cd.writeUInt16LE(0,8);
  cd.writeUInt16LE(method,10);
  cd.writeUInt16LE(0,12);
  cd.writeUInt16LE(0,14);
  cd.writeUInt32LE(crc,16);
  cd.writeUInt32LE(compressed.length,20);
  cd.writeUInt32LE(content.length,24);
  cd.writeUInt16LE(nameBuf.length,28);
  cd.writeUInt16LE(0,30);
  cd.writeUInt16LE(0,32);
  cd.writeUInt16LE(0,34);
  cd.writeUInt16LE(0,36);
  cd.writeUInt32LE(0,38);
  cd.writeUInt32LE(0,42);
  nameBuf.copy(cd,46);

  const eocd=Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG,0);
  eocd.writeUInt16LE(0,4);
  eocd.writeUInt16LE(0,6);
  eocd.writeUInt16LE(1,8);
  eocd.writeUInt16LE(1,10);
  eocd.writeUInt32LE(cd.length,12);
  eocd.writeUInt32LE(cdOffset,16);
  eocd.writeUInt16LE(0,20);

  return Buffer.concat([lfh,compressed,cd,eocd]);
}
