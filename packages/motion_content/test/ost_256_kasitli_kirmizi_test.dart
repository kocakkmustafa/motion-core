// OST-256 (c): KASITLI KIRMIZI. Bu PR birleştirilmez; zorunlu kontrolün
// kırmızıyken birleştirmeyi engellediğini sınar. PR kapatılınca dal silinir.
import 'package:test/test.dart';

void main() {
  test('OST-256 deliberate red: required check must block merge', () {
    expect(1, 2);
  });
}
