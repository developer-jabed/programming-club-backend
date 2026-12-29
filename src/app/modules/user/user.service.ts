import { Prisma, UserRole, UserStatus, Shift } from "@prisma/client";
import type { User } from "@prisma/client";
import bcrypt from "bcrypt";
import httpStatus from "http-status";
import ApiError from "../../errors/api.error.js";
import {
  calculatePagination,
  buildPaginationMeta,
  type PaginationQuery,
} from "../../helper/paginationHelper.js";

import type {
  IUserCreate,
  IUserFilterRequest,
  IUserUpdate,
} from "./user.interface.js";
import { fileUploader, type UploadedFile } from "../../helper/fileUploader.js";
import type { MultipartFile } from "@fastify/multipart";
import { prisma } from "../../shared/prisma.js";
import { sendWelcomeEmail } from "./mail.service.js";
import ExcelJS from "exceljs";
import { buildLearnersPdf } from "./user.pdf.js";

const UserSearchableFields = [
  "name",
  "email",
  "roll",
  "registration",
  "phone",
  "group",
];

// Only these fields can be used for exact filtering / sorting from the query string
const ALLOWED_FILTER_FIELDS = [
  "role",
  "status",
  "semester",
  "shift",
  "group",
  "roll",
  "registration",
  "bloodGroup",
];

const ALLOWED_SORT_FIELDS = [
  "createdAt",
  "updatedAt",
  "name",
  "email",
  "roll",
  "semester",
  "lastLoginAt",
];

// Fields a client must never be able to set through the update payload
const BLOCKED_UPDATE_FIELDS = [
  "id",
  "passwordHash",
  "createdAt",
  "updatedAt",
  "lastLoginAt",
];

// Users with these statuses are never returned by list, get or export
const HIDDEN_STATUSES: UserStatus[] = [
  UserStatus.INACTIVE,
  UserStatus.SUSPENDED,
];

const VISIBLE_USER_WHERE = {
  status: { notIn: HIDDEN_STATUSES },
} satisfies Prisma.UserWhereInput;

const ALLOWED_IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
];
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB
const PROFILE_FOLDER = "programming-club/profile";

const USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  status: true,
  profilePicture: true,
  phone: true,
  roll: true,
  semester: true,
  shift: true,
  group: true,
  registration: true,
  bloodGroup: true,
  presentAddress: true,
  createdAt: true,
  updatedAt: true,
  lastLoginAt: true,
} satisfies Prisma.UserSelect;

const USERS_MAX_LIMIT = 2000;

// Validates and uploads a profile picture, returns its secure URL
const uploadProfilePicture = async (file: MultipartFile): Promise<string> => {
  let uploadedFile: UploadedFile;

  try {
    uploadedFile = await fileUploader.readFileBuffer(file);
  } catch (error: any) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      error?.message || "Invalid file"
    );
  }

  if (!ALLOWED_IMAGE_TYPES.includes(uploadedFile.mimetype)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "Only JPG, PNG, WebP or GIF images are allowed"
    );
  }

  if (uploadedFile.buffer.length > MAX_IMAGE_SIZE) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Image must be 5MB or smaller");
  }

  const result = await fileUploader.uploadToCloudinary(
    uploadedFile,
    PROFILE_FOLDER
  );
  return result.secure_url;
};

// Converts one query-string filter into a safe Prisma condition
const buildFilterCondition = (
  key: string,
  value: unknown
): Prisma.UserWhereInput => {
  if (key === "semester") {
    const semester = Number(value);
    if (!Number.isInteger(semester)) {
      throw new ApiError(httpStatus.BAD_REQUEST, "semester must be a number");
    }
    return { semester };
  }

  if (key === "role") {
    if (!Object.values(UserRole).includes(value as UserRole)) {
      throw new ApiError(httpStatus.BAD_REQUEST, "Invalid role filter");
    }
    return { role: value as UserRole };
  }

  if (key === "status") {
    if (!Object.values(UserStatus).includes(value as UserStatus)) {
      throw new ApiError(httpStatus.BAD_REQUEST, "Invalid status filter");
    }
    return { status: value as UserStatus };
  }

  // Corrected: only DAY | MORNING (matches Prisma enum)
  if (key === "shift") {
    if (!Object.values(Shift).includes(value as Shift)) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Invalid shift filter. Allowed values: DAY, MORNING"
      );
    }
    return { shift: value as Shift };
  }

  return { [key]: { equals: value } } as Prisma.UserWhereInput;
};

const createUser = async (
  payload: IUserCreate,
  file?: MultipartFile
): Promise<Partial<User> & { emailSent: boolean; emailError?: string }> => {
  const isExist = await prisma.user.findUnique({
    where: { email: payload.email },
  });

  if (isExist) {
    throw new ApiError(
      httpStatus.CONFLICT,
      "User already exists with this email"
    );
  }

  if (payload.registration) {
    const registrationExist = await prisma.user.findUnique({
      where: { registration: payload.registration },
    });
    if (registrationExist) {
      throw new ApiError(
        httpStatus.CONFLICT,
        "User already exists with this registration number"
      );
    }
  }

  const hashedPassword = await bcrypt.hash(payload.password, 12);

  let profilePicture: string | undefined;

  if (file) {
    profilePicture = await uploadProfilePicture(file);
  }

  let result: User;
  try {
    result = await prisma.user.create({
      data: {
        email: payload.email,
        passwordHash: hashedPassword,
        name: payload.name,
        role: payload.role || UserRole.MEMBER,
        phone: payload.phone,
        roll: payload.roll,
        semester: payload.semester,
        shift: payload.shift,
        group: payload.group,
        registration: payload.registration,
        bloodGroup: payload.bloodGroup,
        presentAddress: payload.presentAddress,
        profilePicture,
        status: UserStatus.ACTIVE,
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new ApiError(
        httpStatus.CONFLICT,
        "Email or registration number already exists"
      );
    }
    throw error;
  }

  const mail = await sendWelcomeEmail({
    name: result.name,
    email: result.email,
    password: payload.password,
  });

  console.log(
    `[createUser] user=${result.email} emailSent=${mail.sent}` +
      (mail.error ? ` error=${mail.error}` : "")
  );

  const { passwordHash, ...userWithoutPassword } = result;
  return {
    ...userWithoutPassword,
    emailSent: mail.sent,
    ...(process.env.NODE_ENV !== "production" && mail.error
      ? { emailError: mail.error }
      : {}),
  };
};

// Shared by list and export: visibility rule + search + exact filters
const buildUserWhere = (
  filters: IUserFilterRequest
): Prisma.UserWhereInput => {
  const { searchTerm, ...filterData } = filters as Record<string, any>;
  const andConditions: Prisma.UserWhereInput[] = [VISIBLE_USER_WHERE];

  // Search
  if (searchTerm) {
    andConditions.push({
      OR: UserSearchableFields.map((field) => ({
        [field]: {
          contains: searchTerm,
          mode: "insensitive",
        },
      })),
    });
  }

  // Exact filters (whitelisted, empty values ignored)
  const filterConditions = Object.entries(filterData)
    .filter(
      ([key, value]) =>
        ALLOWED_FILTER_FIELDS.includes(key) &&
        value !== undefined &&
        value !== null &&
        value !== ""
    )
    .map(([key, value]) => buildFilterCondition(key, value));

  andConditions.push(...filterConditions);

  return { AND: andConditions };
};

const getAllUsers = async (
  filters: IUserFilterRequest,
  query: PaginationQuery
) => {
  const { page, limit, skip, take, sortBy, sortOrder } = calculatePagination(
    query,
    "createdAt",
    USERS_MAX_LIMIT
  );

  const whereConditions = buildUserWhere(filters);

  const safeSortBy = ALLOWED_SORT_FIELDS.includes(sortBy)
    ? sortBy
    : "createdAt";

  const [result, total] = await Promise.all([
    prisma.user.findMany({
      where: whereConditions,
      skip,
      take,
      orderBy: {
        [safeSortBy]: sortOrder,
      },
      select: USER_SELECT,
    }),
    prisma.user.count({ where: whereConditions }),
  ]);

  return {
    meta: buildPaginationMeta(total, {
      page,
      limit,
      skip,
      take,
      sortBy: safeSortBy,
      sortOrder,
    }),
    data: result,
  };
};

const getSingleUser = async (id: string) => {
  const result = await prisma.user.findFirst({
    where: { id, ...VISIBLE_USER_WHERE },
    select: USER_SELECT,
  });

  if (!result) {
    throw new ApiError(httpStatus.NOT_FOUND, "User not found");
  }

  return result;
};

const updateUser = async (
  id: string,
  payload: IUserUpdate,
  file?: MultipartFile
) => {
  const isExist = await prisma.user.findUnique({ where: { id } });

  if (!isExist) {
    throw new ApiError(httpStatus.NOT_FOUND, "User not found");
  }

  const body: IUserUpdate & { email?: string } = payload;
  const dataToUpdate: any = { ...body };

  for (const field of BLOCKED_UPDATE_FIELDS) {
    delete dataToUpdate[field];
  }

  if (body.email && body.email !== isExist.email) {
    const emailTaken = await prisma.user.findUnique({
      where: { email: body.email },
    });
    if (emailTaken) {
      throw new ApiError(httpStatus.CONFLICT, "Email is already in use");
    }
  }

  if (payload.registration && payload.registration !== isExist.registration) {
    const registrationTaken = await prisma.user.findUnique({
      where: { registration: payload.registration },
    });
    if (registrationTaken) {
      throw new ApiError(
        httpStatus.CONFLICT,
        "Registration number is already in use"
      );
    }
  }

  if (file) {
    dataToUpdate.profilePicture = await uploadProfilePicture(file);
  } else if ((payload as any).profilePicture === null) {
    dataToUpdate.profilePicture = null;
  } else {
    delete dataToUpdate.profilePicture;
  }

  if (payload.password) {
    dataToUpdate.passwordHash = await bcrypt.hash(payload.password, 12);
  }
  delete dataToUpdate.password;

  try {
    return await prisma.user.update({
      where: { id },
      data: dataToUpdate,
      select: USER_SELECT,
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new ApiError(
        httpStatus.CONFLICT,
        "Email or registration number already exists"
      );
    }
    throw error;
  }
};

const deleteUser = async (id: string) => {
  const isExist = await prisma.user.findUnique({ where: { id } });

  if (!isExist) {
    throw new ApiError(httpStatus.NOT_FOUND, "User not found");
  }

  const result = await prisma.user.update({
    where: { id },
    data: { status: UserStatus.INACTIVE },
    select: USER_SELECT,
  });

  return result;
};

// ─────────────────────────────────────────────────────────────
// Export helpers (PDF / Excel)
// ─────────────────────────────────────────────────────────────

const EXPORT_SELECT = {
  name: true,
  phone: true,
  roll: true,
  semester: true,
  shift: true,
  group: true,
} satisfies Prisma.UserSelect;

const EXPORT_ORDER: Prisma.UserOrderByWithRelationInput[] = [
  { semester: "asc" },
  { group: "asc" },
  { name: "asc" },
];

type ExportUser = Prisma.UserGetPayload<{ select: typeof EXPORT_SELECT }>;

const toExportRows = (users: ExportUser[]) =>
  users.map((u, idx) => ({
    serial: idx + 1,
    name: u.name,
    phone: u.phone ?? "",
    roll: u.roll?.trim() ?? "",
    semester: u.semester ?? "",
    shift: u.shift ?? "",
    group: u.group ?? "",
  }));

/** Same filter logic as getAllUsers, but returns ALL matching rows (no pagination) */
const getUsersForExport = async (filters: IUserFilterRequest) => {
  const users = await prisma.user.findMany({
    // Default: only learners (MEMBER). Remove the role line if you want all roles.
    where: { AND: [{ role: UserRole.MEMBER }, buildUserWhere(filters)] },
    select: EXPORT_SELECT,
    orderBy: EXPORT_ORDER,
  });

  return toExportRows(users);
};

// Ignore surrounding spaces and letter case when comparing rolls
const rollKey = (roll: string | null) => (roll ?? "").trim().toLowerCase();

/** Members with a missing roll first, then duplicate rolls. No login check. */
const exportInactiveMembersPdf = async (
  ..._args: unknown[]
): Promise<Buffer> => {
  const users = await prisma.user.findMany({
    where: { role: UserRole.MEMBER, ...VISIBLE_USER_WHERE },
    select: EXPORT_SELECT,
    orderBy: EXPORT_ORDER,
  });

  const counts = new Map<string, number>();
  for (const u of users) {
    const key = rollKey(u.roll);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const missing = users.filter((u) => !rollKey(u.roll));
  const duplicates = users
    .filter((u) => (counts.get(rollKey(u.roll)) ?? 0) > 1)
    .sort((a, b) =>
      rollKey(a.roll).localeCompare(rollKey(b.roll), undefined, {
        numeric: true,
      })
    );

  return buildLearnersPdf(toExportRows([...missing, ...duplicates]));
};

const exportUsersPdf = async (filters: IUserFilterRequest): Promise<Buffer> =>
  buildLearnersPdf(await getUsersForExport(filters));

const exportUsersExcel = async (
  filters: IUserFilterRequest
): Promise<Buffer> => {
  const learners = await getUsersForExport(filters);

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Learners");

  sheet.columns = [
    { header: "SL", key: "serial", width: 8 },
    { header: "Name", key: "name", width: 28 },
    { header: "Phone", key: "phone", width: 16 },
    { header: "Roll", key: "roll", width: 14 },
    { header: "Semester", key: "semester", width: 12 },
    { header: "Shift", key: "shift", width: 12 },
    { header: "Group", key: "group", width: 12 },
  ];

  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).alignment = { vertical: "middle", horizontal: "center" };

  learners.forEach((l) => sheet.addRow(l));

  // Center columns
  ["A", "D", "E", "F", "G"].forEach((c) => {
    sheet.getColumn(c).alignment = { horizontal: "center" };
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
};

export const UserService = {
  createUser,
  getAllUsers,
  getSingleUser,
  updateUser,
  deleteUser,
  exportUsersPdf,
  exportUsersExcel,
  exportInactiveMembersPdf,
};