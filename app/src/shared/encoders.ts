/** H.264 encoders Aditor can use, best first: hardware encoders, then the optional OpenH264 download. */
const ENCODER_PRIORITY = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libopenh264']

/** The usable encoders among `available`, best first. */
export function orderEncoders(available: string[]): string[] {
  return ENCODER_PRIORITY.filter((encoder) => available.includes(encoder))
}
