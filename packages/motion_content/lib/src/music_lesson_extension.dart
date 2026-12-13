import 'dart:typed_data';

import 'lesson_envelope.dart';
import 'lesson_json.dart';
import 'strict_json.dart';

/// Music-specific part of a lesson, stored under `extensions.music`.
///
/// Policies: unknown keys are `ContentErrorCode.schema`; explicit `null` on
/// an optional key (`repertoire`, `legacy`, `referenceAudio.brief`) is
/// rejected. `practice` is validated shallowly (required keys present, task
/// text, `pass` an object); deeper drill rules stay in the app. No value
/// equality: compare through [toJson].
final class MusicLessonExtension {
  const MusicLessonExtension({
    required this.course,
    required this.level,
    required this.referenceAudio,
    required this.practice,
    required this.fallback,
    this.repertoire,
    this.legacy,
  });

  /// Course code (for example `gtr`, `voc`, `pno`, `ear`).
  final String course;
  final int level;
  final Map<String, Object?> referenceAudio;
  final Map<String, Object?> practice;
  final String fallback;
  final String? repertoire;

  /// Source reference of the Ostinato v1 lesson.
  final String? legacy;

  static const String name = 'music';

  /// Ostinato rule: a music lesson takes 2-30 minutes.
  static const int minMinutes = 2;
  static const int maxMinutes = 30;

  static const Set<String> _required = {
    'course',
    'level',
    'referenceAudio',
    'practice',
    'fallback',
  };
  static const Set<String> _optional = {'repertoire', 'legacy'};
  static const Set<String> _practiceRequired = {
    'measurement',
    'engineSteps',
    'task',
    'pass',
  };

  /// Keys of the flat Ostinato v1 lesson that belong to this extension.
  static const Set<String> _flatKeys = {
    'referenceAudio',
    'practice',
    'fallback',
    'repertoire',
    'legacy',
  };
  static final RegExp _flatIdPattern = RegExp(r'^([a-z]+)-s([1-9])-');

  /// Parses `extensions.music` of [envelope]; null when the lesson has none.
  /// Also applies the 2-30 minutes rule of the music domain.
  static MusicLessonExtension? fromEnvelope(MotionLessonEnvelope envelope) {
    final raw = envelope.extension(name);
    if (raw == null) return null;
    if (envelope.minutes < minMinutes || envelope.minutes > maxMinutes) {
      lessonSchemaFail(envelope.id);
    }
    return MusicLessonExtension.fromJson(raw);
  }

  /// Decodes a flat Ostinato v1 lesson (music keys at top level) into an
  /// envelope with `extensions.music`. `course` and `level` come from the id
  /// (`<course>-s<level>-...`); content is not altered.
  static MotionLessonEnvelope splitFlat(Uint8List bytes) {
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
      (_flatKeys.contains(entry.key) ? music : envelope)[entry.key] =
          entry.value;
    }
    envelope['extensions'] = {name: music};
    final lesson = MotionLessonEnvelope.fromJson(envelope);
    fromEnvelope(lesson); // validate eagerly
    return lesson;
  }

  factory MusicLessonExtension.fromJson(Object? json) {
    final m = lessonObject(json, _required, optional: _optional);
    final level = m['level'];
    if (level is! int || level < 1) lessonSchemaFail();
    final audio = lessonObject(
      m['referenceAudio'],
      {'kinds'},
      optional: {'brief'},
    );
    lessonStrings(audio['kinds']);
    if (audio.containsKey('brief')) lessonText(audio['brief']);
    final practice = m['practice'];
    if (practice is! Map<String, Object?> ||
        !practice.keys.toSet().containsAll(_practiceRequired)) {
      lessonSchemaFail();
    }
    lessonStrings(practice['measurement']);
    lessonStrings(practice['engineSteps']);
    lessonText(practice['task']);
    if (practice['pass'] is! Map<String, Object?>) lessonSchemaFail();
    return MusicLessonExtension(
      course: lessonString(m['course']),
      level: level,
      referenceAudio: freezeJson(audio)! as Map<String, Object?>,
      practice: freezeJson(practice)! as Map<String, Object?>,
      fallback: lessonString(m['fallback']),
      repertoire: m.containsKey('repertoire')
          ? lessonString(m['repertoire'])
          : null,
      legacy: m.containsKey('legacy') ? lessonString(m['legacy']) : null,
    );
  }

  Map<String, Object?> toJson() => {
    'course': course,
    'level': level,
    'referenceAudio': referenceAudio,
    'practice': practice,
    'fallback': fallback,
    if (repertoire != null) 'repertoire': repertoire,
    if (legacy != null) 'legacy': legacy,
  };
}
