/// Decides whether an incoming deep link is an auth callback this app may hand
/// to Supabase's session detection.
///
/// Today's rule (kept verbatim for the red step of DEN-GV-39): only scheme,
/// host and path are compared; the query and fragment are not inspected.
bool isMotionAuthCallback(Uri uri, Uri redirect) {
  return uri.scheme == redirect.scheme &&
      uri.host == redirect.host &&
      uri.path == redirect.path;
}
