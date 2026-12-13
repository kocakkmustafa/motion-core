import 'dart:typed_data';

import 'content_error.dart';
import 'lesson_json.dart';
import 'music_lesson_extension.dart';
import 'strict_json.dart';

export 'lesson_json.dart' show MotionLocalizedText;

/// App-independent lesson envelope shared by every Motion product.
///
/// Wire shape: the envelope keys below plus an optional `extensions` object
/// mapping an extension name to an object. Unknown-key policy:
/// * top level: strict, any other key is `ContentErrorCode.schema`;
/// * `extensions.music`: parsed strictly into [MusicLessonExtension];
/// * every other extension name is preserved verbatim (deeply unmodifiable)
///   and re-emitted by [toJson], so a product never loses foreign data.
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
    this.legacy,
    this.extensions = const {},
  });

  final String id;
  final MotionLocalizedText title;
  final MotionLocalizedText goal;
  final List<MotionLocalizedText> explanation;
  final int minutes;
  final List<String> prerequisites;
  final List<String> safety;
  final List<MotionLocalizedText> selfCheck;
  final List<MotionLessonCommonError> commonErrors;
  final MotionLocalizedText adaptation;

  /// Content awaits expert sign-off.
  final bool expertPending;
  final String? legacy;

  /// Raw extensions by name; includes `music` in its raw form.
  final Map<String, Object?> extensions;

  /// Parsed music extension, or null when the lesson has none.
  MusicLessonExtension? get musicExtension {
    final raw = extensions['music'];
    return raw == null ? null : MusicLessonExtension.fromJson(raw);
  }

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
  static const Set<String> _optional = {'legacy', 'extensions'};

  /// Keys of the flat Ostinato (v1) lesson that belong to the music extension.
  static const Set<String> _flatMusicKeys = {
    'referenceAudio',
    'practice',
    'fallback',
    'repertoire',
  };
  static final RegExp _flatIdPattern = RegExp(r'^([a-z]+)-s([1-9])-');

  /// Decodes envelope JSON with the strict decoder.
  static MotionLessonEnvelope decode(Uint8List bytes) =>
      MotionLessonEnvelope.fromJson(const StrictJsonDecoder().decode(bytes));

  /// Decodes a flat v1 music lesson (one object, music keys at top level)
  /// into envelope + music extension. `course` and `level` are derived from
  /// the id (`<course>-s<level>-...`). Content is not altered.
  static MotionLessonEnvelope splitMusicLesson(Uint8List bytes) {
    final raw = const StrictJsonDecoder().decode(bytes);
    if (raw is! Map<String, Object?>) lessonSchemaFail();
    final match = _flatIdPattern.firstMatch(lessonString(raw['id']));
    if (match == null) lessonSchemaFail();
    final envelope = <String, Object?>{};
    final music = <String, Object?>{
      'course': match.group(1),
      'level': int.parse(match.group(2)!),
    };
    for (final entry in raw.entries) {
      (_flatMusicKeys.contains(entry.key) ? music : envelope)[entry.key] =
          entry.value;
    }
    envelope['extensions'] = {'music': music};
    return MotionLessonEnvelope.fromJson(envelope);
  }

  factory MotionLessonEnvelope.fromJson(Object? json) {
    final m = lessonObject(json, _required, optional: _optional);
    final id = lessonString(m['id']);
    final minutes = m['minutes'];
    if (minutes is! int || minutes < 2 || minutes > 30) lessonSchemaFail(id);
    final expertPending = m['expertPending'];
    if (expertPending is! bool) lessonSchemaFail(id);
    final rawErrors = m['commonErrors'];
    if (rawErrors is! List<Object?>) lessonSchemaFail(id);
    final rawExt = m['extensions'];
    if (rawExt != null && rawExt is! Map<String, Object?>) lessonSchemaFail(id);
    final extensions =
        (rawExt == null ? const <String, Object?>{} : freezeJson(rawExt))!
            as Map<String, Object?>;
    final lesson = MotionLessonEnvelope(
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
      legacy: m['legacy'] == null ? null : lessonString(m['legacy']),
      extensions: extensions,
    );
    // Validate the known extension eagerly so bad music data fails at decode.
    lesson.musicExtension;
    return lesson;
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
    if (legacy != null) 'legacy': legacy,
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
