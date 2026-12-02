import type { IncomingMessage } from 'node:http';
import { HttpException, HttpStatus } from '@nestjs/common';
import {
  CAMERA_STATION_V2_RULES,
  EnrollmentCapturePose,
  FACE_PHONE_COMPRESSION_SPEC,
  FACE_PHONE_SCAN_SPEC,
  FaceEnrollmentErrorCode,
  FaceScanErrorCode,
  type FaceScanErrorBody,
} from '@gym/contracts';
import { throwFaceEnrollmentError } from '../face-recognition/v2/face-v2-embedding-provider.interface';

export interface ParsedMultipartEnrollmentSample {
  ordinal: number;
  filename: string;
  contentType: string;
  pose: EnrollmentCapturePose | null;
  bytes: Buffer;
}

export interface ParsedMultipartEnrollmentPayload {
  stationId: string;
  deviceId: string;
  captureSessionId: string;
  requestId: string;
  challengeToken: string;
  totalMultipartBytes: number;
  samples: ParsedMultipartEnrollmentSample[];
}

export interface ParsedMultipartScanPayload {
  stationId: string;
  deviceId: string;
  requestId: string;
  challengeToken: string;
  totalMultipartBytes: number;
  frame: {
    filename: string;
    contentType: string;
    bytes: Buffer;
  };
}

export function throwFaceScanError(
  status: HttpStatus,
  code: FaceScanErrorCode,
  message: string,
): never {
  const body: FaceScanErrorBody = {
    statusCode: status,
    code,
    message,
    error: HttpStatus[status] ?? 'Error',
  };
  throw new HttpException(body, status);
}

const ALLOWED_TEXT_FIELDS = new Set([
  'stationId',
  'deviceId',
  'captureSessionId',
  'requestId',
  'challengeToken',
  'poses',
]);

const TAMPERED_TARGET_FIELDS = new Set([
  'memberId',
  'draftReference',
  'ownerDraftRef',
  'actorId',
  'userId',
  'modelVersion',
  'preprocessVersion',
  'detectorModelVersion',
  'embedding',
  'embeddings',
  'identityEmbedding',
  'descriptor',
  'mirroredDescriptor',
  'stagedObjectId',
  'stagedObjectIds',
  'consentConfirmed',
  'idPhotoUrl',
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_POSES = new Set<string>([
  EnrollmentCapturePose.FRONT,
  EnrollmentCapturePose.LEFT_SLIGHT,
  EnrollmentCapturePose.RIGHT_SLIGHT,
]);

function extractMultipartBoundary(
  contentTypeHeader: string | undefined,
): string {
  if (!contentTypeHeader) {
    throwFaceEnrollmentError(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Yêu cầu tải ảnh đăng ký phải dùng multipart/form-data nhị phân.',
    );
  }
  const normalized = contentTypeHeader.trim();
  if (!/^multipart\/form-data\s*;/i.test(normalized)) {
    throwFaceEnrollmentError(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Không chấp nhận JSON/Base64; yêu cầu phải là multipart/form-data.',
    );
  }
  const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(normalized);
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
  if (boundary.length < 1 || boundary.length > 70 || /[\r\n]/.test(boundary)) {
    throwFaceEnrollmentError(
      HttpStatus.BAD_REQUEST,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Thiếu hoặc sai định dạng boundary trong multipart/form-data.',
    );
  }
  return boundary;
}

async function readBoundedStreamBytes(
  req: IncomingMessage,
  maxBytes: number,
  deadlineMs: number,
): Promise<Buffer> {
  const declaredLenHeader = req.headers['content-length'];
  if (
    typeof declaredLenHeader === 'string' &&
    declaredLenHeader.trim() !== ''
  ) {
    const declared = Number(declaredLenHeader);
    if (!Number.isFinite(declared) || declared < 0) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Content-Length không hợp lệ.',
      );
    }
    if (declared > maxBytes) {
      throwFaceEnrollmentError(
        HttpStatus.PAYLOAD_TOO_LARGE,
        FaceEnrollmentErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
        'Tổng dung lượng lô ảnh tải lên vượt giới hạn cho phép.',
      );
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.resume();
      reject(err);
    };

    const timer = setTimeout(() => {
      try {
        fail(
          throwFaceEnrollmentError(
            HttpStatus.REQUEST_TIMEOUT,
            FaceEnrollmentErrorCode.UPLOAD_TIMEOUT,
            'Quá thời gian tải lô ảnh lên máy chủ. Vui lòng kiểm tra kết nối mạng và thử lại.',
          ),
        );
      } catch (err) {
        fail(err);
      }
    }, deadlineMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        try {
          throwFaceEnrollmentError(
            HttpStatus.PAYLOAD_TOO_LARGE,
            FaceEnrollmentErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
            'Tổng dung lượng lô ảnh vượt giới hạn an toàn (< 2 MiB).',
          );
        } catch (err) {
          fail(err);
        }
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (totalBytes === 0) {
        try {
          throwFaceEnrollmentError(
            HttpStatus.BAD_REQUEST,
            FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
            'Nội dung tải lên trống.',
          );
        } catch (err) {
          reject(err);
        }
        return;
      }
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = () => {
      try {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
          'Luồng tải ảnh bị gián đoạn.',
        );
      } catch (err) {
        fail(err);
      }
    };

    const onAborted = () => {
      try {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
          'Yêu cầu tải ảnh đã bị hủy trước khi hoàn tất.',
        );
      } catch (err) {
        fail(err);
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function parsePartHeaders(headerBlock: string): {
  name: string;
  filename: string | null;
  contentType: string | null;
} {
  const lines = headerBlock.split('\r\n');
  let disposition = '';
  let contentType: string | null = null;

  for (const rawLine of lines) {
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = rawLine.slice(0, colonIdx).trim().toLowerCase();
    const val = rawLine.slice(colonIdx + 1).trim();
    if (key === 'content-disposition') {
      disposition = val;
    } else if (key === 'content-type') {
      contentType = val;
    }
  }

  if (!/^form-data\s*;/i.test(disposition)) {
    throwFaceEnrollmentError(
      HttpStatus.BAD_REQUEST,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Thiếu Content-Disposition hợp lệ trong phần multipart.',
    );
  }

  const nameMatch = /;\s*name="([^"]+)"/i.exec(disposition);
  const name = (nameMatch?.[1] ?? '').trim();
  if (!name) {
    throwFaceEnrollmentError(
      HttpStatus.BAD_REQUEST,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Thiếu tên trường trong phần multipart.',
    );
  }

  const filenameMatch = /;\s*filename="([^"]*)"/i.exec(disposition);
  const filename = filenameMatch ? filenameMatch[1]! : null;

  return { name, filename, contentType };
}

const ALLOWED_SCAN_TEXT_FIELDS = new Set([
  'stationId',
  'deviceId',
  'requestId',
  'challengeToken',
]);

interface RawMultipartPart {
  name: string;
  filename: string | null;
  contentType: string | null;
  bytes: Buffer;
}

async function readAndSplitBoundedMultipartParts(
  req: IncomingMessage,
  params: {
    maxBytes: number;
    deadlineMs: number;
    maxParts: number;
  },
): Promise<{ totalMultipartBytes: number; parts: RawMultipartPart[] }> {
  const boundary = extractMultipartBoundary(req.headers['content-type']);
  const rawBody = await readBoundedStreamBytes(
    req,
    params.maxBytes,
    params.deadlineMs,
  );

  const firstDelimiter = Buffer.from(`--${boundary}`);
  const nextDelimiter = Buffer.from(`\r\n--${boundary}`);
  const headerSeparator = Buffer.from('\r\n\r\n');

  let cursor = rawBody.indexOf(firstDelimiter);
  if (cursor === -1) {
    throwFaceEnrollmentError(
      HttpStatus.BAD_REQUEST,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Không tìm thấy boundary mở đầu trong multipart payload.',
    );
  }

  const parts: RawMultipartPart[] = [];
  let reachedClosingBoundary = false;

  cursor += firstDelimiter.length;

  while (cursor < rawBody.length) {
    if (
      cursor + 2 <= rawBody.length &&
      rawBody[cursor] === 0x2d &&
      rawBody[cursor + 1] === 0x2d
    ) {
      reachedClosingBoundary = true;
      break;
    }

    if (
      cursor + 2 > rawBody.length ||
      rawBody[cursor] !== 0x0d ||
      rawBody[cursor + 1] !== 0x0a
    ) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Định dạng dòng phân tách multipart không hợp lệ.',
      );
    }
    const partStart = cursor + 2;
    const partEnd = rawBody.indexOf(nextDelimiter, partStart);
    if (partEnd === -1) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Dữ liệu multipart bị cụt trước boundary kết thúc.',
      );
    }

    if (parts.length + 1 > params.maxParts) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Số lượng phần trong multipart vượt quá giới hạn cho phép.',
      );
    }

    const headerEnd = rawBody.indexOf(headerSeparator, partStart);
    if (headerEnd === -1 || headerEnd > partEnd) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Phần multipart thiếu tiêu đề hợp lệ.',
      );
    }

    const headerStr = rawBody.subarray(partStart, headerEnd).toString('utf8');
    const bodyBytes = Buffer.from(rawBody.subarray(headerEnd + 4, partEnd));
    const { name, filename, contentType } = parsePartHeaders(headerStr);
    parts.push({ name, filename, contentType, bytes: bodyBytes });

    cursor = partEnd + nextDelimiter.length;
  }

  if (!reachedClosingBoundary) {
    throwFaceEnrollmentError(
      HttpStatus.BAD_REQUEST,
      FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
      'Thiếu boundary đóng kết thúc multipart/form-data.',
    );
  }

  return { totalMultipartBytes: rawBody.byteLength, parts };
}

export async function readBoundedMultipartEnrollmentRequest(
  req: IncomingMessage,
  options?: {
    maxMultipartBytes?: number;
    deadlineMs?: number;
  },
): Promise<ParsedMultipartEnrollmentPayload> {
  const maxBytes =
    options?.maxMultipartBytes ??
    FACE_PHONE_COMPRESSION_SPEC.maxMultipartBodyBytes;
  const deadlineMs =
    options?.deadlineMs ??
    FACE_PHONE_COMPRESSION_SPEC.multipartUploadDeadlineMs;

  const { totalMultipartBytes, parts } =
    await readAndSplitBoundedMultipartParts(req, {
      maxBytes,
      deadlineMs,
      maxParts: FACE_PHONE_COMPRESSION_SPEC.maxMultipartParts,
    });

  const textFields = new Map<string, string[]>();
  const rawSamples: Array<{
    filename: string;
    contentType: string;
    bytes: Buffer;
  }> = [];

  for (const part of parts) {
    const { name, filename, contentType, bytes: bodyBytes } = part;

    if (TAMPERED_TARGET_FIELDS.has(name)) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.ENROLLMENT_TARGET_TAMPERED,
        `Thiết bị chụp không được phép tự gửi trường đích danh '${name}'.`,
      );
    }

    if (filename !== null || name === 'samples') {
      if (name !== 'samples') {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
          `Tên trường tệp '${name}' không hợp lệ (chỉ chấp nhận 'samples').`,
        );
      }
      const normalizedMime = (contentType ?? '')
        .split(';')[0]!
        .trim()
        .toLowerCase();
      if (normalizedMime !== 'image/jpeg') {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_IMAGE_FORMAT,
          'Mỗi mẫu ảnh tải lên phải khai báo Content-Type là image/jpeg.',
          { sampleOrdinal: rawSamples.length + 1 },
        );
      }
      if (bodyBytes.byteLength === 0) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_IMAGE_FORMAT,
          'Tệp mẫu ảnh trống.',
          { sampleOrdinal: rawSamples.length + 1 },
        );
      }
      if (
        bodyBytes.byteLength > FACE_PHONE_COMPRESSION_SPEC.hardMaxSampleBytes
      ) {
        throwFaceEnrollmentError(
          HttpStatus.PAYLOAD_TOO_LARGE,
          FaceEnrollmentErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
          'Một mẫu ảnh vượt quá giới hạn 512 KiB.',
          { sampleOrdinal: rawSamples.length + 1 },
        );
      }
      // Reject Base64 data URIs stuffed into file parts and verify JPEG SOI magic bytes (FF D8 FF).
      if (
        bodyBytes.byteLength < 16 ||
        bodyBytes[0] !== 0xff ||
        bodyBytes[1] !== 0xd8 ||
        bodyBytes[2] !== 0xff
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_IMAGE_FORMAT,
          'Dữ liệu mẫu không phải tệp JPEG nhị phân hợp lệ.',
          { sampleOrdinal: rawSamples.length + 1 },
        );
      }
      rawSamples.push({
        filename: filename || `sample-${rawSamples.length + 1}.jpg`,
        contentType: 'image/jpeg',
        bytes: bodyBytes,
      });
    } else {
      if (!ALLOWED_TEXT_FIELDS.has(name)) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.ENROLLMENT_TARGET_TAMPERED,
          `Trường dữ liệu '${name}' không được phép trong yêu cầu chụp đăng ký.`,
        );
      }
      if (
        bodyBytes.byteLength >
        FACE_PHONE_COMPRESSION_SPEC.maxMultipartTextFieldBytes
      ) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
          `Giá trị trường '${name}' vượt quá độ dài cho phép.`,
        );
      }
      const list = textFields.get(name) ?? [];
      list.push(bodyBytes.toString('utf8').trim());
      textFields.set(name, list);
    }
  }

  if (
    rawSamples.length < FACE_PHONE_COMPRESSION_SPEC.minSampleCount ||
    rawSamples.length > FACE_PHONE_COMPRESSION_SPEC.maxSampleCount
  ) {
    throwFaceEnrollmentError(
      HttpStatus.BAD_REQUEST,
      FaceEnrollmentErrorCode.SAMPLE_COUNT_OUT_OF_BOUNDS,
      `Cần gửi từ ${FACE_PHONE_COMPRESSION_SPEC.minSampleCount} đến ${FACE_PHONE_COMPRESSION_SPEC.maxSampleCount} ảnh mẫu mỗi lần đăng ký.`,
    );
  }

  const readSingleField = (
    key: string,
    pattern: RegExp,
    label: string,
  ): string => {
    const values = textFields.get(key);
    if (!values || values.length !== 1 || !pattern.test(values[0]!)) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        `Trường '${label}' thiếu hoặc không đúng định dạng.`,
      );
    }
    return values[0]!;
  };

  const stationId = readSingleField(
    'stationId',
    /^[a-zA-Z0-9_-]{1,50}$/,
    'stationId',
  );
  const deviceId = readSingleField(
    'deviceId',
    /^[a-zA-Z0-9._:-]{8,64}$/,
    'deviceId',
  );
  const captureSessionId = readSingleField(
    'captureSessionId',
    UUID_REGEX,
    'captureSessionId',
  );
  const requestId = readSingleField(
    'requestId',
    new RegExp(
      `^[a-zA-Z0-9_-]{${CAMERA_STATION_V2_RULES.requestIdMinLength},${CAMERA_STATION_V2_RULES.requestIdMaxLength}}$`,
    ),
    'requestId',
  );
  const challengeToken = readSingleField(
    'challengeToken',
    new RegExp(
      `^[A-Za-z0-9_-]{${CAMERA_STATION_V2_RULES.challengeMinLength},${CAMERA_STATION_V2_RULES.challengeMaxLength}}$`,
    ),
    'challengeToken',
  );

  let parsedPoses: Array<EnrollmentCapturePose | null> = [];
  const rawPoseEntries = textFields.get('poses') ?? [];
  if (rawPoseEntries.length === 1 && rawPoseEntries[0]!.startsWith('[')) {
    let arr: unknown;
    try {
      arr = JSON.parse(rawPoseEntries[0]!);
    } catch {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Danh sách góc chụp (poses) không phải JSON hợp lệ.',
      );
    }
    if (!Array.isArray(arr) || arr.length !== rawSamples.length) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Số lượng góc chụp (poses) phải khớp với số lượng ảnh mẫu.',
      );
    }
    parsedPoses = arr.map((item) => {
      if (typeof item !== 'string' || !VALID_POSES.has(item)) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
          'Giá trị góc chụp không hợp lệ.',
        );
      }
      return item as EnrollmentCapturePose;
    });
  } else if (rawPoseEntries.length > 0) {
    if (rawPoseEntries.length !== rawSamples.length) {
      throwFaceEnrollmentError(
        HttpStatus.BAD_REQUEST,
        FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
        'Số lượng góc chụp (poses) phải khớp với số lượng ảnh mẫu.',
      );
    }
    parsedPoses = rawPoseEntries.map((item) => {
      if (!VALID_POSES.has(item)) {
        throwFaceEnrollmentError(
          HttpStatus.BAD_REQUEST,
          FaceEnrollmentErrorCode.INVALID_MULTIPART_UPLOAD,
          'Giá trị góc chụp không hợp lệ.',
        );
      }
      return item as EnrollmentCapturePose;
    });
  }

  return {
    stationId,
    deviceId,
    captureSessionId,
    requestId,
    challengeToken,
    totalMultipartBytes,
    samples: rawSamples.map((s, index) => ({
      ordinal: index + 1,
      filename: s.filename,
      contentType: s.contentType,
      pose: parsedPoses[index] ?? null,
      bytes: s.bytes,
    })),
  };
}

/**
 * Parses a P5 bounded `multipart/form-data` single-JPEG scan request (`POST /checkins/camera/v2/scan`),
 * sharing the exact same bounded stream & RFC multipart splitter as P4 enrollment while strictly
 * rejecting any client-chosen identity/model/revision fields or unexpected multipart parts.
 */
export async function readBoundedMultipartScanRequest(
  req: IncomingMessage,
  options?: {
    maxMultipartBytes?: number;
    deadlineMs?: number;
  },
): Promise<ParsedMultipartScanPayload> {
  const maxBytes =
    options?.maxMultipartBytes ?? FACE_PHONE_SCAN_SPEC.maxMultipartBodyBytes;
  const deadlineMs =
    options?.deadlineMs ?? FACE_PHONE_SCAN_SPEC.multipartUploadDeadlineMs;

  const { totalMultipartBytes, parts } =
    await readAndSplitBoundedMultipartParts(req, {
      maxBytes,
      deadlineMs,
      maxParts: FACE_PHONE_SCAN_SPEC.maxMultipartParts,
    });

  const textFields = new Map<string, string[]>();
  const rawFrames: Array<{
    filename: string;
    contentType: string;
    bytes: Buffer;
  }> = [];

  for (const part of parts) {
    const { name, filename, contentType, bytes: bodyBytes } = part;

    if (filename !== null || name === FACE_PHONE_SCAN_SPEC.frameFieldName) {
      if (name !== FACE_PHONE_SCAN_SPEC.frameFieldName) {
        if (name === 'samples') {
          throwFaceScanError(
            HttpStatus.BAD_REQUEST,
            FaceScanErrorCode.SCAN_FRAME_COUNT_INVALID,
            'Yêu cầu quét ra vào chỉ chấp nhận đúng một ảnh JPEG trong trường frame.',
          );
        }
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.SCAN_CLIENT_IDENTITY_FORBIDDEN,
          `Trường tệp '${name}' không được phép trong yêu cầu quét khuôn mặt.`,
        );
      }

      if (rawFrames.length >= 1) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.SCAN_FRAME_COUNT_INVALID,
          'Mỗi lượt quét chỉ được gửi đúng một khung hình JPEG.',
        );
      }

      const normalizedMime = (contentType ?? '')
        .split(';')[0]!
        .trim()
        .toLowerCase();
      if (normalizedMime !== FACE_PHONE_SCAN_SPEC.allowedContentType) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.INVALID_IMAGE_FORMAT,
          'Khung hình quét phải khai báo Content-Type là image/jpeg.',
        );
      }
      if (bodyBytes.byteLength === 0) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.INVALID_IMAGE_FORMAT,
          'Khung hình quét trống.',
        );
      }
      if (bodyBytes.byteLength > FACE_PHONE_SCAN_SPEC.hardMaxFrameBytes) {
        throwFaceScanError(
          HttpStatus.PAYLOAD_TOO_LARGE,
          FaceScanErrorCode.UPLOAD_PAYLOAD_TOO_LARGE,
          'Dung lượng khung hình quét vượt giới hạn 512 KiB.',
        );
      }
      if (
        bodyBytes.byteLength < 16 ||
        bodyBytes[0] !== 0xff ||
        bodyBytes[1] !== 0xd8 ||
        bodyBytes[2] !== 0xff
      ) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.INVALID_IMAGE_FORMAT,
          'Dữ liệu gửi lên không phải ảnh JPEG nhị phân hợp lệ.',
        );
      }

      rawFrames.push({
        filename: filename || 'scan.jpg',
        contentType: 'image/jpeg',
        bytes: bodyBytes,
      });
    } else {
      if (!ALLOWED_SCAN_TEXT_FIELDS.has(name)) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.SCAN_CLIENT_IDENTITY_FORBIDDEN,
          `Thiết bị quét không được phép gửi trường '${name}'.`,
        );
      }
      if (
        bodyBytes.byteLength > FACE_PHONE_SCAN_SPEC.maxMultipartTextFieldBytes
      ) {
        throwFaceScanError(
          HttpStatus.BAD_REQUEST,
          FaceScanErrorCode.INVALID_MULTIPART_UPLOAD,
          `Giá trị trường '${name}' vượt quá độ dài cho phép.`,
        );
      }
      const list = textFields.get(name) ?? [];
      list.push(bodyBytes.toString('utf8').trim());
      textFields.set(name, list);
    }
  }

  if (rawFrames.length !== 1) {
    throwFaceScanError(
      HttpStatus.BAD_REQUEST,
      FaceScanErrorCode.SCAN_FRAME_COUNT_INVALID,
      'Cần gửi đúng một khung hình JPEG trong trường frame.',
    );
  }

  const readSingleScanField = (
    key: string,
    pattern: RegExp,
    label: string,
  ): string => {
    const values = textFields.get(key);
    if (!values || values.length !== 1 || !pattern.test(values[0]!)) {
      throwFaceScanError(
        HttpStatus.BAD_REQUEST,
        FaceScanErrorCode.INVALID_MULTIPART_UPLOAD,
        `Trường '${label}' thiếu hoặc không đúng định dạng.`,
      );
    }
    return values[0]!;
  };

  const stationId = readSingleScanField(
    'stationId',
    /^[a-zA-Z0-9_-]{1,50}$/,
    'stationId',
  );
  const deviceId = readSingleScanField(
    'deviceId',
    /^[a-zA-Z0-9._:-]{8,64}$/,
    'deviceId',
  );
  const requestId = readSingleScanField(
    'requestId',
    new RegExp(
      `^[a-zA-Z0-9_-]{${CAMERA_STATION_V2_RULES.requestIdMinLength},${CAMERA_STATION_V2_RULES.requestIdMaxLength}}$`,
    ),
    'requestId',
  );
  const challengeToken = readSingleScanField(
    'challengeToken',
    new RegExp(
      `^[A-Za-z0-9_-]{${CAMERA_STATION_V2_RULES.challengeMinLength},${CAMERA_STATION_V2_RULES.challengeMaxLength}}$`,
    ),
    'challengeToken',
  );

  return {
    stationId,
    deviceId,
    requestId,
    challengeToken,
    totalMultipartBytes,
    frame: rawFrames[0]!,
  };
}
