/** Wall-clock time as the machine showed it: "YYYY-MM-DD HH:MM:SS". Never converted between time zones. */
export type WallClock = string;
export type DateOrder = "DMY" | "MDY" | "YMD";
export type FileFormat = "text" | "excel" | "access" | "sql";
export type Profile = "essl" | "zkteco";

export interface ParsedPunch {
  /** the machine as the file names it (vendor device id, machine column value, or "" for "the whole file") */
  machineKey: string;
  enrolled: string;
  at: WallClock;
  direction: string | null;
  /** the vendor's own record number, where there is one: finds old punches that arrive late */
  ref?: { table: string; id: number };
}

/** Where a vendor table stood when it was read. */
export interface TableMark { rows: number; max: number }

export interface ParsedMachine {
  key: string;
  name: string | null;
  /** only when it looks like a real serial number; otherwise the user chooses the machine */
  serial: string | null;
  punches: number;
  first: WallClock | null;
  last: WallClock | null;
}

/** A person as the source lists them. Only allow-listed fields; never templates, ID numbers or passwords. */
export interface ParsedPerson {
  /** stable key within the source: vendor record id, or "dc:<enrolled>" for text files */
  key: string;
  code: string | null;
  deviceCode: string;
  name: string | null;
  status: "active" | "left" | null;
  department: string | null;
  joinedOn: string | null;
  leftOn: string | null;
}

export type RejectReason =
  | "enrolled_missing" | "enrolled_invalid" | "date_missing" | "date_invalid" | "time_missing" | "time_invalid"
  | "date_out_of_range" | "row_too_short" | "person_unknown";

export interface Rejected { row: number; reason: RejectReason; value?: string }

/** What the vendor's software says about one person's day. For the comparison report only; never a source of punches. */
export interface VendorDay { deviceCode: string; day: string; firstIn: WallClock | null; lastOut: WallClock | null; status: string | null }

export interface ParseResult {
  format: FileFormat;
  profile: Profile | null;
  machines: ParsedMachine[];
  people: ParsedPerson[];
  punches: ParsedPunch[];
  rejected: Rejected[];
  rejectedCount: number;
  rowsRead: number;
  tablesRead: string[];
  vendorDays?: VendorDay[];
  marks?: Record<string, TableMark>;
}

/** Column choice for tabular files (text, Excel, an Access table without a profile). Indexes into `columns`. */
export interface Mapping {
  hasHeader: boolean;
  enrolled: number;
  datetime: number | null;
  date: number | null;
  time: number | null;
  code: number | null;
  name: number | null;
  machine: number | null;
  direction: number | null;
  dateOrder: DateOrder;
}

export interface Tabular {
  columns: string[];
  hasHeader: boolean;
  /** data rows only (header removed), every cell as text */
  rows: string[][];
  /** line/row number in the file of rows[0], for messages */
  firstRowNumber: number;
}

export interface Container { name: string; rows: number }

export type InspectResult =
  | { format: "access"; profile: Profile; tables: Container[]; parsed: ParseResult }
  | { format: FileFormat; profile: null; containers: Container[]; container: string | null;
      columns: string[]; hasHeader: boolean; sample: string[][]; suggested: Mapping; encoding?: string };

export interface ReadOptions {
  password?: string | undefined;
  /** sheet or table for tabular formats */
  container?: string | undefined;
  mapping?: Mapping | undefined;
  /** treat "hasHeader" override from the user when inspecting */
  hasHeader?: boolean | undefined;
  /** year bounds for sanity (machines with a reset clock produce year 2000 or 2155) */
  maxYear?: number | undefined;
}

export type ConnectorErrorCode =
  | "unsupported_type" | "xls_old" | "sql_dump_later" | "bak_later" | "mysql_raw" | "empty_file" | "file_damaged"
  | "password_needed" | "password_wrong" | "profile_columns_missing" | "table_not_found" | "mapping_invalid"
  | "profile_not_found" | "login_failed" | "server_unreachable" | "query_failed"
  | "folder_not_found" | "folder_no_access" | "folder_not_answering" | "file_in_use" | "file_still_changing" | "share_login_failed"
  | "too_many_rows" | "parse_timeout" | "parse_memory" | "parse_failed";

export class ConnectorError extends Error {
  constructor(public readonly code: ConnectorErrorCode, public readonly details?: unknown) { super(code); }
}
