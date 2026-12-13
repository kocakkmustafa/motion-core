import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:motion_content/motion_content.dart';
import 'package:test/test.dart';

Uint8List bytes(Object? value) =>
    Uint8List.fromList(utf8.encode(jsonEncode(value)));

Map<String, Object?> minimal() => {
  'id': 'demo-001',
  'title': {'en': 'Title', 'tr': 'Baslik'},
  'goal': {'en': 'Goal'},
  'explanation': [
    {'en': 'One'},
  ],
  'minutes': 5,
  'prerequisites': <String>[],
  'safety': <String>[],
  'selfCheck': <Object?>[],
  'commonErrors': <Object?>[],
  'adaptation': {'en': 'Adapt'},
  'expertPending': false,
};

ContentErrorCode failure(Object? value) {
  try {
    MotionLessonEnvelope.decode(bytes(value));
  } on ContentException catch (error) {
    return error.error.code;
  }
  throw StateError('Expected rejection');
}

Uint8List fixture(String name) =>
    File('test/fixtures/lessons/$name.json').readAsBytesSync();

void main() {
  test('lesson without any extension parses and has no music extension', () {
    final lesson = MotionLessonEnvelope.decode(bytes(minimal()));
    expect(lesson.id, 'demo-001');
    expect(lesson.title['tr'], 'Baslik');
    expect(lesson.minutes, 5);
    expect(lesson.extensions, isEmpty);
    expect(lesson.musicExtension, isNull);
  });

  test('round trip is stable', () {
    final first = MotionLessonEnvelope.decode(bytes(minimal()));
    final second = MotionLessonEnvelope.decode(bytes(first.toJson()));
    expect(second.toJson(), first.toJson());
    expect(jsonEncode(second.toJson()), jsonEncode(first.toJson()));
  });

  test('unknown extension is preserved verbatim', () {
    final source = minimal()
      ..['extensions'] = {
        'chess': {'opening': 'e4', 'depth': 3},
      };
    final lesson = MotionLessonEnvelope.decode(bytes(source));
    expect(lesson.extensions['chess'], {'opening': 'e4', 'depth': 3});
    expect(lesson.musicExtension, isNull);
    final again = MotionLessonEnvelope.decode(bytes(lesson.toJson()));
    expect(again.extensions['chess'], {'opening': 'e4', 'depth': 3});
  });

  test('unknown top-level key is rejected as schema error', () {
    expect(failure(minimal()..['surprise'] = 1), ContentErrorCode.schema);
  });

  test('missing required key, bad minutes and empty text are rejected', () {
    expect(failure(minimal()..remove('goal')), ContentErrorCode.schema);
    expect(failure(minimal()..['minutes'] = 0), ContentErrorCode.schema);
    expect(
      failure(minimal()..['title'] = {'en': ' '}),
      ContentErrorCode.schema,
    );
    expect(
      failure(minimal()..['title'] = <String, String>{}),
      ContentErrorCode.schema,
    );
  });

  test('duplicate JSON key is rejected by the strict decoder', () {
    final raw = Uint8List.fromList(utf8.encode('{"id":"a","id":"b"}'));
    expect(
      () => MotionLessonEnvelope.decode(raw),
      throwsA(
        isA<ContentException>().having(
          (e) => e.error.code,
          'code',
          ContentErrorCode.duplicateJsonKey,
        ),
      ),
    );
  });

  test('music extension rejects unknown keys', () {
    final source = minimal()
      ..['extensions'] = {
        'music': {'fallback': 'noEngine', 'bogus': 1},
      };
    expect(failure(source), ContentErrorCode.schema);
  });

  for (final name in ['gtr-s1-m01-01', 'gtr-s1-m02-02']) {
    test('real Ostinato lesson $name splits into envelope + music', () {
      final flat = MotionLessonEnvelope.splitMusicLesson(fixture(name));
      final music = flat.musicExtension!;
      expect(flat.id, name);
      expect(flat.title['en'], isNotEmpty);
      expect(flat.minutes, inInclusiveRange(2, 30));
      expect(music.course, 'gtr');
      expect(music.level, 1);
      expect(music.fallback, isNotEmpty);
      expect(music.practice['measurement'], isA<List<Object?>>());
      // music-only keys are not on the envelope surface.
      expect(flat.toJson().containsKey('practice'), isFalse);
      expect(flat.toJson().containsKey('fallback'), isFalse);
      // gidis-donus
      final again = MotionLessonEnvelope.decode(bytes(flat.toJson()));
      expect(again.toJson(), flat.toJson());
      expect(again.musicExtension!.course, 'gtr');
    });
  }

  test('split keeps tempo of a measured lesson', () {
    final lesson = MotionLessonEnvelope.splitMusicLesson(
      fixture('gtr-s1-m02-02'),
    );
    final practice = lesson.musicExtension!.practice;
    expect(practice['sequence'], isA<String>());
    expect(practice['tempo'], {'open': 50, 'target': 60});
  });
}
