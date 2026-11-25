package local.aios.glass.meta;

/** Converts tightly packed I420 frames; rejects inconsistent SDK frame metadata. */
public final class I420FrameConverter {
  private I420FrameConverter() {}

  public static boolean isValid(byte[] input, int width, int height) {
    if (input == null || width <= 0 || height <= 0 || (width & 1) != 0 || (height & 1) != 0) {
      return false;
    }
    long pixels = (long) width * height;
    long required = pixels + pixels / 2;
    return required <= Integer.MAX_VALUE && required == input.length;
  }

  public static byte[] toNv21(byte[] input, int width, int height) {
    if (!isValid(input, width, height)) return null;
    long pixels = (long) width * height;
    long required = pixels + pixels / 2;
    int size = (int) pixels;
    int quarter = size / 4;
    byte[] output = new byte[(int) required];
    System.arraycopy(input, 0, output, 0, size);
    for (int n = 0; n < quarter; n++) {
      output[size + 2 * n] = input[size + quarter + n];
      output[size + 2 * n + 1] = input[size + n];
    }
    return output;
  }

  /** Fast planar resampling keeps a fixed encoder size across DAT quality changes. */
  public static byte[] resize(byte[] input, int width, int height, int targetWidth, int targetHeight) {
    if (!isValid(input, width, height) || targetWidth <= 0 || targetHeight <= 0
        || (targetWidth & 1) != 0 || (targetHeight & 1) != 0) return null;
    long pixels = (long) targetWidth * targetHeight;
    if (pixels + pixels / 2 > Integer.MAX_VALUE) return null;
    // Do not silently stretch a different camera orientation/aspect ratio.
    if ((long) width * targetHeight != (long) height * targetWidth) return null;
    if (width == targetWidth && height == targetHeight) return input;
    byte[] output = new byte[(int) (pixels + pixels / 2)];
    int sourceOffset = 0, targetOffset = 0;
    for (int plane = 0; plane < 3; plane++) {
      int sw = plane == 0 ? width : width / 2;
      int sh = plane == 0 ? height : height / 2;
      int tw = plane == 0 ? targetWidth : targetWidth / 2;
      int th = plane == 0 ? targetHeight : targetHeight / 2;
      int[] columns = new int[tw];
      for (int x = 0; x < tw; x++) columns[x] = (int) ((long) x * sw / tw);
      for (int y = 0; y < th; y++) {
        int sourceRow = sourceOffset + (int) ((long) y * sh / th) * sw;
        int targetRow = targetOffset + y * tw;
        for (int x = 0; x < tw; x++) output[targetRow + x] = input[sourceRow + columns[x]];
      }
      sourceOffset += sw * sh;
      targetOffset += tw * th;
    }
    return output;
  }
}
