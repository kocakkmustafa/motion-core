import 'content_error.dart';

/// Locale tag -> non-empty text. At least one locale is required.
typedef MotionLocalizedText = Map<String, String>;

Never lessonSchemaFail([String? contentId]) =>
    failContent(ContentErrorCode.schema, contentId: contentId);

/// Strict object check: every key in [required] present, no key outside
/// [required] + [optional]. Unknown keys are a schema error.
Map<String, Object?> lessonObject(
  Object? value,
  Set<String> required, {
  Set<String> optional = const {},
}) {
  if (value is! Map<String, Object?>) lessonSchemaFail();
  if (!value.keys.toSet().containsAll(required)) lessonSchemaFail();
  if (!required.union(optional).containsAll(value.keys)) lessonSchemaFail();
  // Policy: an explicit null on an optional key is rejected, never dropped.
  for (final key in optional) {
    if (value.containsKey(key) && value[key] == null) lessonSchemaFail();
  }
  return value;
}

String lessonString(Object? value) {
  if (value is! String || value.trim().isEmpty) lessonSchemaFail();
  return value;
}

List<String> lessonStrings(Object? value) {
  if (value is! List<Object?>) lessonSchemaFail();
  return List.unmodifiable(value.map(lessonString));
}

MotionLocalizedText lessonText(Object? value) {
  if (value is! Map<String, Object?> || value.isEmpty) lessonSchemaFail();
  return Map.unmodifiable({
    for (final entry in value.entries) entry.key: lessonString(entry.value),
  });
}

List<MotionLocalizedText> lessonTexts(Object? value) {
  if (value is! List<Object?>) lessonSchemaFail();
  return List.unmodifiable(value.map(lessonText));
}

/// Deep, unmodifiable copy of a decoded JSON value.
Object? freezeJson(Object? value) {
  if (value is Map<String, Object?>) {
    return Map<String, Object?>.unmodifiable({
      for (final entry in value.entries) entry.key: freezeJson(entry.value),
    });
  }
  if (value is List<Object?>) {
    return List<Object?>.unmodifiable(value.map(freezeJson));
  }
  return value;
}
