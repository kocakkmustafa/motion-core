import 'dart:typed_data';

import 'lesson_json.dart';
import 'strict_json.dart';

export 'lesson_json.dart' show MotionLocalizedText;

/// App-independent lesson envelope shared by every Motion product. It knows
/// nothing about any product domain (music included).
///
/// Wire shape: the envelope keys below plus an optional `extensions` object
/// mapping an extension name to an object.
///
/// Policies:
/// * unknown top-level key: `ContentErrorCode.schema`;
/// * explicit `null` on an optional key (`extensions`): rejected;
/// * `extensions: {}` is accepted and dropped by [toJson] (empty is the same
///   as absent);
/// * every extension value must be an object; extensions are preserved
///   verbatim (deeply unmodifiable) and re-emitted by [toJson]; a product
///   resolves its own extension by name with [extension];
/// * no value equality: compare lessons through [toJson].
final class MotionLessonEnvelope {
  const MotionLessonEnvelope({
    required this.id,
    required this.title,
    required this.goal,
    required this.explanation,
    required this.minutes,
    required this.prerequisites,
    required this.safety,
    required this.selfCheck,
    required this.commonErrors,
    required this.adaptation,
    required this.expertPending,
    this.extensions = const {},
  });

  final String id;
  final MotionLocalizedText title;
  final MotionLocalizedText goal;
  final List<MotionLocalizedText> explanation;

  /// Estimated minutes; only required to be positive here. Products add
  /// their own range in their extension.
  final int minutes;
  final List<String> prerequisites;

  /// Opaque safety codes; meaning is product-defined.
  final List<String> safety;
  final List<MotionLocalizedText> selfCheck;
  final List<MotionLessonCommonError> commonErrors;
  final MotionLocalizedText adaptation;

  /// Content awaits expert sign-off.
  final bool expertPending;

  /// Raw extension objects by name.
  final Map<String, Object?> extensions;

  /// Raw object of the extension [name], or null when absent.
  Map<String, Object?>? extension(String name) =>
      extensions[name] as Map<String, Object?>?;

  static const Set<String> _required = {
    'id',
    'title',
    'goal',
    'explanation',
    'minutes',
    'prerequisites',
    'safety',
    'selfCheck',
    'commonErrors',
    'adaptation',
    'expertPending',
  };
  static const Set<String> _optional = {'extensions'};

  /// Decodes envelope JSON with the strict decoder.
  static MotionLessonEnvelope decode(Uint8List bytes) =>
      MotionLessonEnvelope.fromJson(const StrictJsonDecoder().decode(bytes));

  factory MotionLessonEnvelope.fromJson(Object? json) {
    final m = lessonObject(json, _required, optional: _optional);
    final id = lessonString(m['id']);
    final minutes = m['minutes'];
    if (minutes is! int || minutes < 1) lessonSchemaFail(id);
    final expertPending = m['expertPending'];
    if (expertPending is! bool) lessonSchemaFail(id);
    final rawErrors = m['commonErrors'];
    if (rawErrors is! List<Object?>) lessonSchemaFail(id);
    final rawExt = m['extensions'];
    if (rawExt != null) {
      if (rawExt is! Map<String, Object?>) lessonSchemaFail(id);
      if (rawExt.values.any((v) => v is! Map<String, Object?>)) {
        lessonSchemaFail(id);
      }
    }
    return MotionLessonEnvelope(
      id: id,
      title: lessonText(m['title']),
      goal: lessonText(m['goal']),
      explanation: lessonTexts(m['explanation']),
      minutes: minutes,
      prerequisites: lessonStrings(m['prerequisites']),
      safety: lessonStrings(m['safety']),
      selfCheck: lessonTexts(m['selfCheck']),
      commonErrors: List.unmodifiable(
        rawErrors.map(MotionLessonCommonError.fromJson),
      ),
      adaptation: lessonText(m['adaptation']),
      expertPending: expertPending,
      extensions: rawExt == null
          ? const <String, Object?>{}
          : freezeJson(rawExt)! as Map<String, Object?>,
    );
  }

  Map<String, Object?> toJson() => {
    'id': id,
    'title': title,
    'goal': goal,
    'explanation': explanation,
    'minutes': minutes,
    'prerequisites': prerequisites,
    'safety': safety,
    'selfCheck': selfCheck,
    'commonErrors': [for (final e in commonErrors) e.toJson()],
    'adaptation': adaptation,
    'expertPending': expertPending,
    if (extensions.isNotEmpty) 'extensions': extensions,
  };
}

/// A typical mistake and its fix (envelope-level pedagogy).
final class MotionLessonCommonError {
  const MotionLessonCommonError(this.error, this.fix);

  final MotionLocalizedText error;
  final MotionLocalizedText fix;

  factory MotionLessonCommonError.fromJson(Object? json) {
    final m = lessonObject(json, {'error', 'fix'});
    return MotionLessonCommonError(
      lessonText(m['error']),
      lessonText(m['fix']),
    );
  }

  Map<String, Object?> toJson() => {'error': error, 'fix': fix};
}
