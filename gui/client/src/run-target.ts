/** Server instance and run identifier pinning an operation to one exact run. */
export interface RunTarget {
  run_id: string;
  instance: string;
}
